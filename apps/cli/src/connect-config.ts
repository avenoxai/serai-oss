import { hermesHomeDir, type FlowlyPathOptions, type HermesPathOptions } from "./skill-roots.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  mkdirSync
} from "node:fs";
import { join, dirname, isAbsolute, posix, relative, sep, win32 } from "node:path";
import { buildAgentConnectionContract } from "@serai/core";
import { ensureClaudeMcpServer, ensureFlowlyMcpServer, seraiMcpServerEntry, SERAI_MCP_SERVER_NAME } from "./wire.js";
import { hubCommand, hubHookCommand, hookCommandNeedle } from "./hub-invocation.js";
import { defaultRepoRoot } from "./onboard.js";
import { backupRunId, writeBackup } from "./harness-state.js";
import { hermesHubSkillsRoot } from "./hermes-skill-paths.js";
import { HOOK_EVENT_BUDGETS, type HookBudgetEvent } from "./hook-budgets.js";
import { splitShellWords } from "./hook-command-grammar.js";
import {
  formatHermesHostCapabilityFailure,
  inspectHermesHostCapabilities
} from "./hermes-host-capabilities.js";

export { hermesHubSkillsRoot } from "./hermes-skill-paths.js";

export type ConnectConfigResult = {
  surface: string;
  path: string;
  action: "write" | "skip-unchanged";
  reason: string;
};

export interface ConnectConfigOptions extends FlowlyPathOptions {
  /**
   * Test/demo connect flows may intentionally run from throwaway worktrees.
   * Real installs must leave this unset so transient launcher paths are never
   * baked into user agent config.
   */
  allowTransientPaths?: boolean;
  /** Canonical checkout root used to locate the bundled Hermes plugin source. */
  repoRoot?: string;
  /** Reconcile may thread its existing backup run through the plugin replacement. */
  hermesBackupRunId?: string;
  /** Defaults true; `hub update --no-backup` may explicitly disable it. */
  backupHermesPlugin?: boolean;
}

export const HERMES_PLUGIN_NAME = "serai-hermes";
export const HERMES_PLUGIN_SOURCE_REL = join("integrations", "hermes", HERMES_PLUGIN_NAME);
const HERMES_PLUGIN_REQUIRED_FILES = ["plugin.yaml", "__init__.py", "serai_bridge.py", "heartbeat.py"] as const;

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function excludedHermesPluginPath(root: string, path: string): boolean {
  const rel = relative(root, path);
  if (!rel) return false;
  return rel.split(sep).some((part) => part === "tests" || part === "__pycache__");
}

/**
 * Hash the installable plugin tree, excluding developer-only tests and Python
 * bytecode caches. Extra production files are intentionally included so an
 * upgraded Lane P plugin is copied and fingerprinted without a TS allow-list.
 */
export function snapshotHermesPluginDirectory(root: string): Record<string, string> | undefined {
  if (!existsSync(root)) return undefined;
  if (!lstatSync(root).isDirectory()) throw new Error(`Hermes plugin source is not a directory: ${root}`);
  const files: Array<[string, string]> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (excludedHermesPluginPath(root, path)) continue;
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) throw new Error(`Hermes plugin tree contains unsupported non-file entry: ${path}`);
      files.push([relative(root, path).split(sep).join("/"), sha256Bytes(readFileSync(path))]);
    }
  };
  walk(root);
  return Object.fromEntries(files);
}

function assertHermesPluginSource(sourceDir: string): Record<string, string> {
  const snapshot = snapshotHermesPluginDirectory(sourceDir);
  if (!snapshot) throw new Error(`Hermes plugin source not found at ${sourceDir}. Run from a Serai checkout containing integrations/hermes/${HERMES_PLUGIN_NAME}.`);
  for (const required of HERMES_PLUGIN_REQUIRED_FILES) {
    if (!(required in snapshot)) throw new Error(`Hermes plugin source is missing required file ${join(sourceDir, required)}.`);
  }
  return snapshot;
}

/** Back up a whole plugin directory under the standard harness backup root. */
export function backupHermesPluginDirectory(homeDir: string, sourceDir: string, runId: string): string {
  const marker = writeBackup(homeDir, runId, "hermes", `plugin_${HERMES_PLUGIN_NAME}.manifest.json`, `${JSON.stringify(snapshotHermesPluginDirectory(sourceDir) ?? {}, null, 2)}\n`);
  const destination = join(dirname(marker), `plugin_${HERMES_PLUGIN_NAME}`);
  rmSync(destination, { recursive: true, force: true });
  cpSync(sourceDir, destination, { recursive: true, preserveTimestamps: true });
  return destination;
}

function installHermesPlugin(homeDir: string, options: ConnectConfigOptions): ConnectConfigResult {
  const repoRoot = options.repoRoot ?? defaultRepoRoot();
  const sourceDir = join(repoRoot, HERMES_PLUGIN_SOURCE_REL);
  const canonical = assertHermesPluginSource(sourceDir);
  const targetDir = join(hermesHomeDir(homeDir, options), "plugins", HERMES_PLUGIN_NAME);
  const installed = snapshotHermesPluginDirectory(targetDir);
  if (installed && JSON.stringify(installed) === JSON.stringify(canonical)) {
    return { surface: "hermes", path: targetDir, action: "skip-unchanged", reason: "already up to date" };
  }

  if (installed && options.backupHermesPlugin !== false) {
    const runId = options.hermesBackupRunId ?? backupRunId(Date.now(), randomUUID().slice(0, 8));
    backupHermesPluginDirectory(homeDir, targetDir, runId);
  }

  mkdirSync(dirname(targetDir), { recursive: true });
  const stagedDir = `${targetDir}.serai-tmp-${process.pid}`;
  rmSync(stagedDir, { recursive: true, force: true });
  cpSync(sourceDir, stagedDir, {
    recursive: true,
    preserveTimestamps: true,
    filter: (path) => !excludedHermesPluginPath(sourceDir, path)
  });
  rmSync(targetDir, { recursive: true, force: true });
  renameSync(stagedDir, targetDir);
  return {
    surface: "hermes",
    path: targetDir,
    action: "write",
    reason: installed ? "backed up and replaced the managed Hermes plugin" : "installed the managed Hermes plugin"
  };
}

interface YamlBlock {
  start: number;
  end: number;
  indent: number;
  inlineValue: string;
}

function yamlIndent(line: string): number {
  return line.match(/^\s*/)?.[0].length ?? 0;
}

function findYamlMappingBlock(lines: string[], key: string, start = 0, end = lines.length, parentIndent = -1): YamlBlock | undefined {
  const pattern = new RegExp(`^(\\s*)${key.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}\\s*:\\s*(.*)$`);
  for (let index = start; index < end; index += 1) {
    const match = lines[index]?.match(pattern);
    if (!match) continue;
    const indent = match[1]?.length ?? 0;
    if (parentIndent < 0 ? indent !== 0 : indent <= parentIndent) continue;
    let blockEnd = end;
    for (let cursor = index + 1; cursor < end; cursor += 1) {
      const line = lines[cursor] ?? "";
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      if (yamlIndent(line) <= indent) {
        blockEnd = cursor;
        break;
      }
    }
    return { start: index, end: blockEnd, indent, inlineValue: match[2]?.trim() ?? "" };
  }
  return undefined;
}

function findYamlMappingBlocks(lines: string[], key: string, start = 0, end = lines.length, parentIndent = -1): YamlBlock[] {
  const matches: YamlBlock[] = [];
  let cursor = start;
  while (cursor < end) {
    const match = findYamlMappingBlock(lines, key, cursor, end, parentIndent);
    if (!match) break;
    matches.push(match);
    cursor = match.start + 1;
  }
  const directIndent = matches[0]?.indent;
  return directIndent === undefined ? [] : matches.filter((match) => match.indent === directIndent);
}

function duplicateHermesManagedYamlKeys(lines: string[]): string[] {
  const duplicates: string[] = [];
  const inspect = (key: string, start: number, end: number, parentIndent: number, label: string): YamlBlock | undefined => {
    const matches = findYamlMappingBlocks(lines, key, start, end, parentIndent);
    if (matches.length > 1) duplicates.push(label);
    return matches[0];
  };

  const plugins = inspect("plugins", 0, lines.length, -1, "plugins");
  if (plugins) inspect("enabled", plugins.start + 1, plugins.end, plugins.indent, "plugins.enabled");
  const servers = inspect("mcp_servers", 0, lines.length, -1, "mcp_servers");
  const serai = servers
    ? inspect(SERAI_MCP_SERVER_NAME, servers.start + 1, servers.end, servers.indent, `mcp_servers.${SERAI_MCP_SERVER_NAME}`)
    : undefined;
  if (serai) {
    inspect("command", serai.start + 1, serai.end, serai.indent, `mcp_servers.${SERAI_MCP_SERVER_NAME}.command`);
    inspect("args", serai.start + 1, serai.end, serai.indent, `mcp_servers.${SERAI_MCP_SERVER_NAME}.args`);
    const env = inspect("env", serai.start + 1, serai.end, serai.indent, `mcp_servers.${SERAI_MCP_SERVER_NAME}.env`);
    if (env) inspect("SERAI_MCP_SURFACE", env.start + 1, env.end, env.indent, `mcp_servers.${SERAI_MCP_SERVER_NAME}.env.SERAI_MCP_SURFACE`);
  }
  const skills = inspect("skills", 0, lines.length, -1, "skills");
  if (skills) {
    inspect("write_approval", skills.start + 1, skills.end, skills.indent, "skills.write_approval");
    inspect("lifecycle_governor_required", skills.start + 1, skills.end, skills.indent, "skills.lifecycle_governor_required");
    inspect("external_dirs", skills.start + 1, skills.end, skills.indent, "skills.external_dirs");
  }
  return [...new Set(duplicates)].sort();
}

function assertUniqueHermesManagedYamlKeys(lines: string[]): void {
  const duplicates = duplicateHermesManagedYamlKeys(lines);
  if (duplicates.length > 0) {
    throw new Error(`Hermes config contains duplicate managed YAML keys (${duplicates.join(", ")}); left config.yaml untouched.`);
  }
}

function splitYamlInlineComment(value: string): { value: string; comment: string } {
  let quote: "\"" | "'" | undefined;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (quote === "\"") {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (quote === "'") {
      if (char === quote && value[index + 1] === "'") index += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "\"" || char === "'") quote = char;
    else if (char === "#" && (index === 0 || /\s/.test(value[index - 1] ?? ""))) {
      return { value: value.slice(0, index).trimEnd(), comment: value.slice(index).trimEnd() };
    }
  }
  return { value: value.trimEnd(), comment: "" };
}

function parseYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
    try { return JSON.parse(trimmed) as string; } catch { return trimmed.slice(1, -1); }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'");
  return trimmed;
}

function parseYamlFlowList(value: string): string[] | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  const body = trimmed.slice(1, -1).trim();
  if (!body) return [];
  const items: string[] = [];
  let current = "";
  let quote: "\"" | "'" | undefined;
  let escaped = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] ?? "";
    if (quote === "\"") {
      current += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (quote === "'") {
      current += char;
      if (char === quote && body[index + 1] === "'") current += body[++index] ?? "";
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      current += char;
    } else if (char === ",") {
      items.push(parseYamlScalar(current));
      current = "";
    } else {
      current += char;
    }
  }
  items.push(parseYamlScalar(current));
  return items;
}

function yamlDocument(content: string): { lines: string[]; eol: string } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const meaningful = lines
    .map((line, index) => ({ index, value: line.trim() }))
    .filter(({ value }) => value && !value.startsWith("#"));
  // A valid empty flow mapping cannot be followed by block keys in the same YAML
  // document. Remove only that semantic no-op root while preserving comments,
  // blank lines, and EOL style for the surgical managed-key merger below.
  if (meaningful.length === 1 && meaningful[0]?.value === "{}") {
    lines.splice(meaningful[0].index, 1);
  }
  return { lines, eol };
}

function renderYamlDocument(lines: string[], eol: string): string {
  return lines.length === 0 ? "" : `${lines.join(eol)}${eol}`;
}

function ensurePluginEnabled(lines: string[], enabled: boolean): void {
  let plugins = findYamlMappingBlock(lines, "plugins", 0, lines.length, -1);
  if (!plugins) {
    if (!enabled) return;
    if (lines.length > 0 && lines.at(-1)?.trim()) lines.push("");
    lines.push("plugins:", `  enabled:`, `    - ${HERMES_PLUGIN_NAME}`);
    return;
  }
  if (plugins.inlineValue && plugins.inlineValue !== "{}") {
    throw new Error("Cannot surgically edit flow-style Hermes plugins config; convert `plugins: {...}` to a block mapping and retry.");
  }
  if (plugins.inlineValue === "{}") {
    if (!enabled) return;
    lines[plugins.start] = `${" ".repeat(plugins.indent)}plugins:`;
    lines.splice(plugins.start + 1, 0, `${" ".repeat(plugins.indent + 2)}enabled:`, `${" ".repeat(plugins.indent + 4)}- ${HERMES_PLUGIN_NAME}`);
    return;
  }
  plugins = findYamlMappingBlock(lines, "plugins", 0, lines.length, -1)!;
  const enabledBlock = findYamlMappingBlock(lines, "enabled", plugins.start + 1, plugins.end, plugins.indent);
  if (!enabledBlock) {
    if (!enabled) return;
    lines.splice(plugins.end, 0, `${" ".repeat(plugins.indent + 2)}enabled:`, `${" ".repeat(plugins.indent + 4)}- ${HERMES_PLUGIN_NAME}`);
    return;
  }
  const commentSplit = splitYamlInlineComment(enabledBlock.inlineValue);
  if (commentSplit.value) {
    const values = parseYamlFlowList(commentSplit.value);
    if (!values) throw new Error("Hermes plugins.enabled must be a YAML sequence; left config.yaml untouched.");
    const unmanaged = values.filter((value) => value !== HERMES_PLUGIN_NAME);
    const next = enabled ? [...unmanaged, HERMES_PLUGIN_NAME] : unmanaged;
    const suffix = commentSplit.comment ? ` ${commentSplit.comment}` : "";
    lines[enabledBlock.start] = `${" ".repeat(enabledBlock.indent)}enabled: [${next.map((value) => JSON.stringify(value)).join(", ")}]${suffix}`;
    return;
  }
  const itemLines: Array<{ index: number; value: string }> = [];
  for (let index = enabledBlock.start + 1; index < enabledBlock.end; index += 1) {
    const match = lines[index]?.match(/^\s*-\s*(.*)$/);
    if (!match) continue;
    itemLines.push({ index, value: parseYamlScalar(splitYamlInlineComment(match[1] ?? "").value) });
  }
  const managed = itemLines.filter((item) => item.value === HERMES_PLUGIN_NAME);
  if (enabled) {
    if (managed.length === 0) lines.splice(enabledBlock.end, 0, `${" ".repeat(enabledBlock.indent + 2)}- ${HERMES_PLUGIN_NAME}`);
    else if (managed.length > 1) {
      for (const duplicate of managed.slice(1).reverse()) lines.splice(duplicate.index, 1);
    }
    return;
  }
  for (const item of managed.reverse()) lines.splice(item.index, 1);
  if (managed.length > 0 && itemLines.length === managed.length) {
    lines[enabledBlock.start] = `${" ".repeat(enabledBlock.indent)}enabled: []`;
  }
}

function renderHermesMcpEntry(entry: { command: string; args: string[]; env?: Record<string, string> }, indent: number): string[] {
  const pad = " ".repeat(indent);
  const child = " ".repeat(indent + 2);
  const envPad = " ".repeat(indent + 4);
  return [
    `${pad}${SERAI_MCP_SERVER_NAME}:`,
    `${child}command: ${JSON.stringify(entry.command)}`,
    `${child}args: [${entry.args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
    `${child}env:`,
    `${envPad}SERAI_MCP_SURFACE: ${JSON.stringify(entry.env?.SERAI_MCP_SURFACE ?? "hermes")}`
  ];
}

function ensureHermesMcp(lines: string[], entry: { command: string; args: string[]; env?: Record<string, string> }, enabled: boolean): void {
  let servers = findYamlMappingBlock(lines, "mcp_servers", 0, lines.length, -1);
  if (!servers) {
    if (!enabled) return;
    if (lines.length > 0 && lines.at(-1)?.trim()) lines.push("");
    lines.push("mcp_servers:", ...renderHermesMcpEntry(entry, 2));
    return;
  }
  if (servers.inlineValue && servers.inlineValue !== "{}") {
    throw new Error("Cannot surgically edit flow-style Hermes mcp_servers config; convert it to a block mapping and retry.");
  }
  if (servers.inlineValue === "{}") {
    if (!enabled) return;
    lines[servers.start] = `${" ".repeat(servers.indent)}mcp_servers:`;
    lines.splice(servers.start + 1, 0, ...renderHermesMcpEntry(entry, servers.indent + 2));
    return;
  }
  servers = findYamlMappingBlock(lines, "mcp_servers", 0, lines.length, -1)!;
  const managed = findYamlMappingBlock(lines, SERAI_MCP_SERVER_NAME, servers.start + 1, servers.end, servers.indent);
  if (!managed) {
    if (enabled) lines.splice(servers.end, 0, ...renderHermesMcpEntry(entry, servers.indent + 2));
    return;
  }
  if (enabled) lines.splice(managed.start, managed.end - managed.start, ...renderHermesMcpEntry(entry, managed.indent));
  else lines.splice(managed.start, managed.end - managed.start);
}

function yamlChildScalar(lines: string[], parent: YamlBlock, key: string): string | undefined {
  const child = findYamlMappingBlock(lines, key, parent.start + 1, parent.end, parent.indent);
  if (!child) return undefined;
  return parseYamlScalar(splitYamlInlineComment(child.inlineValue).value);
}

function yamlChildStringList(lines: string[], parent: YamlBlock, key: string): string[] | undefined {
  const child = findYamlMappingBlock(lines, key, parent.start + 1, parent.end, parent.indent);
  if (!child) return undefined;
  const inline = splitYamlInlineComment(child.inlineValue).value;
  if (inline) return parseYamlFlowList(inline);
  const values: string[] = [];
  for (let index = child.start + 1; index < child.end; index += 1) {
    const match = lines[index]?.match(/^\s*-\s*(.*)$/);
    if (match) values.push(parseYamlScalar(splitYamlInlineComment(match[1] ?? "").value));
  }
  return values;
}

export interface HermesManagedSkillsConfig {
  writeApproval?: boolean;
  lifecycleGovernorRequired?: boolean;
  externalDirs: string[];
}

export interface HermesManagedSkillsOwnership {
  previousWriteApproval: boolean | null;
  previousLifecycleGovernorRequired: boolean | null;
  externalRoot: string;
  externalRootPreexisting: boolean;
}

function parseYamlBoolean(value: string): boolean | undefined {
  const normalized = parseYamlScalar(splitYamlInlineComment(value).value).toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return undefined;
}

export function inspectHermesManagedSkillsConfig(content: string): HermesManagedSkillsConfig {
  const { lines } = yamlDocument(content);
  if (duplicateHermesManagedYamlKeys(lines).length > 0) {
    return { writeApproval: undefined, lifecycleGovernorRequired: undefined, externalDirs: [] };
  }
  const skills = findYamlMappingBlock(lines, "skills", 0, lines.length, -1);
  if (!skills || (skills.inlineValue && skills.inlineValue !== "{}")) {
    return { writeApproval: undefined, lifecycleGovernorRequired: undefined, externalDirs: [] };
  }
  const writeApproval = findYamlMappingBlock(lines, "write_approval", skills.start + 1, skills.end, skills.indent);
  const lifecycleGovernorRequired = findYamlMappingBlock(lines, "lifecycle_governor_required", skills.start + 1, skills.end, skills.indent);
  return {
    writeApproval: writeApproval ? parseYamlBoolean(writeApproval.inlineValue) : undefined,
    lifecycleGovernorRequired: lifecycleGovernorRequired ? parseYamlBoolean(lifecycleGovernorRequired.inlineValue) : undefined,
    externalDirs: yamlChildStringList(lines, skills, "external_dirs") ?? []
  };
}

function ensureHermesManagedSkills(lines: string[], externalRoot: string): void {
  let skills = findYamlMappingBlock(lines, "skills", 0, lines.length, -1);
  if (!skills) {
    if (lines.length > 0 && lines.at(-1)?.trim()) lines.push("");
    lines.push(
      "skills:",
      "  write_approval: true",
      "  lifecycle_governor_required: true",
      "  external_dirs:",
      `    - ${JSON.stringify(externalRoot)}`
    );
    return;
  }
  if (skills.inlineValue && skills.inlineValue !== "{}") {
    throw new Error("Cannot surgically edit flow-style Hermes skills config; convert `skills: {...}` to a block mapping and retry.");
  }
  if (skills.inlineValue === "{}") {
    lines[skills.start] = `${" ".repeat(skills.indent)}skills:`;
    lines.splice(
      skills.start + 1,
      0,
      `${" ".repeat(skills.indent + 2)}write_approval: true`,
      `${" ".repeat(skills.indent + 2)}lifecycle_governor_required: true`,
      `${" ".repeat(skills.indent + 2)}external_dirs:`,
      `${" ".repeat(skills.indent + 4)}- ${JSON.stringify(externalRoot)}`
    );
    return;
  }

  skills = findYamlMappingBlock(lines, "skills", 0, lines.length, -1)!;
  const writeApproval = findYamlMappingBlock(lines, "write_approval", skills.start + 1, skills.end, skills.indent);
  if (!writeApproval) {
    lines.splice(skills.end, 0, `${" ".repeat(skills.indent + 2)}write_approval: true`);
  } else {
    const split = splitYamlInlineComment(writeApproval.inlineValue);
    if (parseYamlBoolean(writeApproval.inlineValue) === undefined) {
      throw new Error("Hermes skills.write_approval must be a YAML boolean; left config.yaml untouched.");
    }
    const suffix = split.comment ? ` ${split.comment}` : "";
    lines[writeApproval.start] = `${" ".repeat(writeApproval.indent)}write_approval: true${suffix}`;
  }

  skills = findYamlMappingBlock(lines, "skills", 0, lines.length, -1)!;
  const lifecycleGovernorRequired = findYamlMappingBlock(lines, "lifecycle_governor_required", skills.start + 1, skills.end, skills.indent);
  if (!lifecycleGovernorRequired) {
    lines.splice(skills.end, 0, `${" ".repeat(skills.indent + 2)}lifecycle_governor_required: true`);
  } else {
    const split = splitYamlInlineComment(lifecycleGovernorRequired.inlineValue);
    if (parseYamlBoolean(lifecycleGovernorRequired.inlineValue) === undefined) {
      throw new Error("Hermes skills.lifecycle_governor_required must be a YAML boolean; left config.yaml untouched.");
    }
    const suffix = split.comment ? ` ${split.comment}` : "";
    lines[lifecycleGovernorRequired.start] = `${" ".repeat(lifecycleGovernorRequired.indent)}lifecycle_governor_required: true${suffix}`;
  }

  skills = findYamlMappingBlock(lines, "skills", 0, lines.length, -1)!;
  const externalDirs = findYamlMappingBlock(lines, "external_dirs", skills.start + 1, skills.end, skills.indent);
  if (!externalDirs) {
    lines.splice(
      skills.end,
      0,
      `${" ".repeat(skills.indent + 2)}external_dirs:`,
      `${" ".repeat(skills.indent + 4)}- ${JSON.stringify(externalRoot)}`
    );
    return;
  }
  const split = splitYamlInlineComment(externalDirs.inlineValue);
  if (split.value) {
    const values = parseYamlFlowList(split.value);
    if (!values) throw new Error("Hermes skills.external_dirs must be a YAML sequence; left config.yaml untouched.");
    const next = [...values.filter((value) => value !== externalRoot), externalRoot];
    const suffix = split.comment ? ` ${split.comment}` : "";
    lines[externalDirs.start] = `${" ".repeat(externalDirs.indent)}external_dirs: [${next.map((value) => JSON.stringify(value)).join(", ")}]${suffix}`;
    return;
  }
  const entries: Array<{ index: number; value: string }> = [];
  for (let index = externalDirs.start + 1; index < externalDirs.end; index += 1) {
    const match = lines[index]?.match(/^\s*-\s*(.*)$/);
    if (match) entries.push({ index, value: parseYamlScalar(splitYamlInlineComment(match[1] ?? "").value) });
  }
  const managed = entries.filter((entry) => entry.value === externalRoot);
  if (managed.length === 0) {
    lines.splice(externalDirs.end, 0, `${" ".repeat(externalDirs.indent + 2)}- ${JSON.stringify(externalRoot)}`);
  } else if (managed.length > 1) {
    for (const duplicate of managed.slice(1).reverse()) lines.splice(duplicate.index, 1);
  }
}

function removeHermesManagedSkills(lines: string[], ownership?: HermesManagedSkillsOwnership): void {
  if (!ownership) return;
  let skills = findYamlMappingBlock(lines, "skills", 0, lines.length, -1);
  if (!skills) return;
  if (skills.inlineValue && skills.inlineValue !== "{}") {
    throw new Error("Cannot surgically edit flow-style Hermes skills config; left config.yaml untouched.");
  }
  if (skills.inlineValue === "{}") return;

  const externalDirs = findYamlMappingBlock(lines, "external_dirs", skills.start + 1, skills.end, skills.indent);
  if (externalDirs && !ownership.externalRootPreexisting) {
    const split = splitYamlInlineComment(externalDirs.inlineValue);
    if (split.value) {
      const values = parseYamlFlowList(split.value);
      if (!values) throw new Error("Hermes skills.external_dirs must be a YAML sequence; left config.yaml untouched.");
      const next = values.filter((value) => value !== ownership.externalRoot);
      const suffix = split.comment ? ` ${split.comment}` : "";
      if (next.length > 0) {
        lines[externalDirs.start] = `${" ".repeat(externalDirs.indent)}external_dirs: [${next.map((value) => JSON.stringify(value)).join(", ")}]${suffix}`;
      } else if (split.comment) {
        lines[externalDirs.start] = `${" ".repeat(externalDirs.indent)}external_dirs: [] ${split.comment}`;
      } else {
        lines.splice(externalDirs.start, externalDirs.end - externalDirs.start);
      }
    } else {
      const managedIndexes: number[] = [];
      let itemCount = 0;
      for (let index = externalDirs.start + 1; index < externalDirs.end; index += 1) {
        const match = lines[index]?.match(/^\s*-\s*(.*)$/);
        if (!match) continue;
        itemCount += 1;
        if (parseYamlScalar(splitYamlInlineComment(match[1] ?? "").value) === ownership.externalRoot) managedIndexes.push(index);
      }
      for (const index of managedIndexes.reverse()) lines.splice(index, 1);
      if (managedIndexes.length > 0 && managedIndexes.length === itemCount) {
        const refreshedSkills = findYamlMappingBlock(lines, "skills", 0, lines.length, -1)!;
        const refreshedExternal = findYamlMappingBlock(lines, "external_dirs", refreshedSkills.start + 1, refreshedSkills.end, refreshedSkills.indent);
        if (refreshedExternal) lines.splice(refreshedExternal.start, refreshedExternal.end - refreshedExternal.start);
      }
    }
  }

  skills = findYamlMappingBlock(lines, "skills", 0, lines.length, -1);
  if (!skills) return;
  const writeApproval = findYamlMappingBlock(lines, "write_approval", skills.start + 1, skills.end, skills.indent);
  if (writeApproval && parseYamlBoolean(writeApproval.inlineValue) === true) {
    const split = splitYamlInlineComment(writeApproval.inlineValue);
    if (ownership.previousWriteApproval === null) {
      if (split.comment) lines[writeApproval.start] = `${" ".repeat(writeApproval.indent)}${split.comment}`;
      else lines.splice(writeApproval.start, writeApproval.end - writeApproval.start);
    } else if (ownership.previousWriteApproval !== null) {
      const suffix = split.comment ? ` ${split.comment}` : "";
      lines[writeApproval.start] = `${" ".repeat(writeApproval.indent)}write_approval: ${ownership.previousWriteApproval ? "true" : "false"}${suffix}`;
    }
  }

  skills = findYamlMappingBlock(lines, "skills", 0, lines.length, -1);
  if (!skills) return;
  const lifecycleGovernorRequired = findYamlMappingBlock(lines, "lifecycle_governor_required", skills.start + 1, skills.end, skills.indent);
  if (lifecycleGovernorRequired && parseYamlBoolean(lifecycleGovernorRequired.inlineValue) === true) {
    const split = splitYamlInlineComment(lifecycleGovernorRequired.inlineValue);
    if (ownership.previousLifecycleGovernorRequired === null) {
      if (split.comment) lines[lifecycleGovernorRequired.start] = `${" ".repeat(lifecycleGovernorRequired.indent)}${split.comment}`;
      else lines.splice(lifecycleGovernorRequired.start, lifecycleGovernorRequired.end - lifecycleGovernorRequired.start);
    } else if (ownership.previousLifecycleGovernorRequired !== null) {
      const suffix = split.comment ? ` ${split.comment}` : "";
      lines[lifecycleGovernorRequired.start] = `${" ".repeat(lifecycleGovernorRequired.indent)}lifecycle_governor_required: ${ownership.previousLifecycleGovernorRequired ? "true" : "false"}${suffix}`;
    }
  }
}

/** Return only Serai-managed Hermes config state; unrelated YAML is ignored. */
export function inspectHermesManagedConfig(content: string): { pluginEnabled: boolean; mcpEntry: unknown } {
  const { lines } = yamlDocument(content);
  const duplicateKeys = duplicateHermesManagedYamlKeys(lines);
  if (duplicateKeys.length > 0) {
    return { pluginEnabled: false, mcpEntry: { duplicateManagedKeys: duplicateKeys } };
  }
  const plugins = findYamlMappingBlock(lines, "plugins", 0, lines.length, -1);
  const enabled = plugins ? yamlChildStringList(lines, plugins, "enabled") : undefined;
  const servers = findYamlMappingBlock(lines, "mcp_servers", 0, lines.length, -1);
  const serai = servers ? findYamlMappingBlock(lines, SERAI_MCP_SERVER_NAME, servers.start + 1, servers.end, servers.indent) : undefined;
  if (!serai) return { pluginEnabled: enabled?.includes(HERMES_PLUGIN_NAME) ?? false, mcpEntry: undefined };
  const env = findYamlMappingBlock(lines, "env", serai.start + 1, serai.end, serai.indent);
  const knownKeys = new Set(["command", "args", "env"]);
  const unexpectedKeys: string[] = [];
  for (let index = serai.start + 1; index < serai.end; index += 1) {
    const match = lines[index]?.match(/^(\s*)([A-Za-z0-9_-]+)\s*:/);
    if (!match || (match[1]?.length ?? 0) !== serai.indent + 2) continue;
    if (!knownKeys.has(match[2] ?? "")) unexpectedKeys.push(match[2] ?? "");
  }
  const unexpectedEnvKeys: string[] = [];
  if (env) {
    for (let index = env.start + 1; index < env.end; index += 1) {
      const match = lines[index]?.match(/^(\s*)([A-Za-z0-9_-]+)\s*:/);
      if (!match || (match[1]?.length ?? 0) !== env.indent + 2) continue;
      if (match[2] !== "SERAI_MCP_SURFACE") unexpectedEnvKeys.push(match[2] ?? "");
    }
  }
  const entry: Record<string, unknown> = {
    command: yamlChildScalar(lines, serai, "command"),
    args: yamlChildStringList(lines, serai, "args"),
    env: { SERAI_MCP_SURFACE: env ? yamlChildScalar(lines, env, "SERAI_MCP_SURFACE") : undefined }
  };
  if (unexpectedKeys.length > 0) entry.unexpectedKeys = unexpectedKeys.sort();
  if (unexpectedEnvKeys.length > 0) entry.unexpectedEnvKeys = unexpectedEnvKeys.sort();
  return { pluginEnabled: enabled?.includes(HERMES_PLUGIN_NAME) ?? false, mcpEntry: entry };
}

export function updateHermesManagedConfig(
  content: string,
  entry: { command: string; args: string[]; env?: Record<string, string> },
  externalRoot?: string
): string {
  const { lines, eol } = yamlDocument(content);
  assertUniqueHermesManagedYamlKeys(lines);
  ensurePluginEnabled(lines, true);
  ensureHermesMcp(lines, entry, true);
  if (externalRoot) {
    ensureHermesManagedSkills(lines, externalRoot);
    const skills = findYamlMappingBlock(lines, "skills", 0, lines.length, -1);
    if (skills && skills.start > 0 && lines[skills.start - 1]?.trim()) lines.splice(skills.start, 0, "");
  }
  return renderYamlDocument(lines, eol);
}

export function removeHermesManagedConfig(content: string, ownership?: HermesManagedSkillsOwnership): string {
  const { lines, eol } = yamlDocument(content);
  ensurePluginEnabled(lines, false);
  ensureHermesMcp(lines, seraiMcpServerEntry(undefined, "hermes"), false);
  removeHermesManagedSkills(lines, ownership);
  const removeEmptyManagedBlock = (key: string, allowedChild?: string): void => {
    const block = findYamlMappingBlock(lines, key, 0, lines.length, -1);
    if (!block || block.inlineValue) return;
    const body = lines.slice(block.start + 1, block.end);
    if (body.some((line) => line.trimStart().startsWith("#"))) return;
    const directKeys = body.flatMap((line) => {
      const match = line.match(/^(\s*)([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      return match && (match[1]?.length ?? 0) === block.indent + 2 ? [{ key: match[2] ?? "", value: match[3]?.trim() ?? "" }] : [];
    });
    const empty = directKeys.length === 0
      || (allowedChild !== undefined && directKeys.length === 1 && directKeys[0]?.key === allowedChild && directKeys[0]?.value === "[]");
    if (!empty) return;
    lines.splice(block.start, block.end - block.start);
    if (block.start > 0 && lines[block.start - 1] === "" && (block.start >= lines.length || lines[block.start] === "")) lines.splice(block.start - 1, 1);
  };
  removeEmptyManagedBlock("plugins", "enabled");
  removeEmptyManagedBlock("mcp_servers");
  removeEmptyManagedBlock("skills");
  return renderYamlDocument(lines, eol);
}

export const CLAUDE_CODE_PRETOOL_MATCHER = "Write|Edit|MultiEdit|NotebookEdit|Bash|WebFetch|WebSearch|mcp__.*";
export const CLAUDE_CODE_POSTTOOL_MATCHER = `${CLAUDE_CODE_PRETOOL_MATCHER}|Skill|Read`;

/**
 * Transient checkout roots that must never be baked into anything Serai generates.
 *
 * Exported so the machine-wide `~/.local/bin/hub` shim writer (`hub-shim.ts`) can
 * enforce the same denylist. That writer needs it because this module's own guard
 * cannot see the hazard: `assertGeneratedCommandIsPersistent` inspects the rendered
 * hook/MCP *command string*, and once the shim is on PATH `resolveHubInvocationParts`
 * renders the bare token `hub` (hub-invocation.ts) — no absolute path, nothing to
 * reject — while the poisoned checkout lives one indirection below, in the shim's
 * baked `REPO_ROOT`.
 *
 * The match is LEXICAL and covers every spelling of a temp root:
 * - macOS realpaths `/tmp` to `/private/tmp` and `/var` to `/private/var`, so a checkout reached
 *   through `pwd -P`, a git worktree or a physical TMPDIR is spelled `/private/tmp/...` or
 *   `/private/var/folders/...`. Both spellings are listed; an unrelated `/home/a/private/tmp` is not.
 * - the roots themselves match, not only their children, with or without a trailing slash.
 * - `.`, `..` and repeated separators are collapsed, so `/Users/a/../../tmp/x` cannot dodge it; the
 *   uncollapsed spelling is judged too, so `/tmp/../x` stays refused.
 * - macOS volumes are case-insensitive by default, so there (and only there) `/TMP/x` is `/tmp/x`.
 * - On Windows (and only there) the per-user `AppData\Local\Temp` and the system `Windows\Temp`
 *   are refused as well, in any letter case and with either separator.
 *
 * A symlink that merely POINTS into a temp root cannot be seen lexically; the command-string
 * guard below resolves that case, and `classifyHubShimRepoRoot` does its own realpath.
 */
const TRANSIENT_ROOTS = [
  "/tmp",
  "/private/tmp",
  "/var/tmp",
  "/private/var/tmp",
  "/var/folders",
  "/private/var/folders",
  "/dev/shm"
] as const;
const FLEET_CACHE_SEGMENT = "/.serai/cache/fleets";

// Windows temp roots, judged on the forward-slash, lower-cased spelling (Windows paths are
// case-insensitive and take either separator):
// - the per-user temp directory `<profile>\AppData\Local\Temp`, matched as a segment sequence so
//   a relocated profile (`D:\Profiles\me\AppData\Local\Temp`) is covered too;
// - the system temp directory `<drive>:\Windows\Temp`, anchored at the drive root (with or
//   without the `\\?\` / `\\.\` device prefix) so a project folder that merely contains a
//   `Windows\Temp` segment is not refused.
const WIN32_PROFILE_TEMP_SEGMENT = "/appdata/local/temp";
const WIN32_SYSTEM_TEMP = /^(?:\/[?.]\/)?(?:[a-z]:)?\/windows\/temp(?:\/|$)/;

/**
 * The win32 arm of {@link forbiddenGeneratedPath}. Same lexical rules as the POSIX arm: only an
 * absolute path is judged, the roots themselves match as well as their children, and both the
 * spelling as written and the one with dot segments collapsed are judged, so a path that reaches
 * a temp root through `..` and one that passes through a temp root are both refused. A trailing
 * dot or space on a segment is dropped first, because Windows drops it (`Temp.` is `Temp`).
 * An 8.3 short name (`APPDAT~1`) cannot be recognised lexically.
 *
 * Dot segments are collapsed twice: by the POSIX rules, and by the Windows rules, which stop at
 * the drive root. Windows reads `C:\..\Windows\Temp` as `C:\Windows\Temp`, while a POSIX
 * collapse lets the `..` consume the drive letter and so loses the anchor of the system root.
 */
function forbiddenWindowsTempPath(path: string): boolean {
  if (!win32.isAbsolute(path)) return false;
  const spell = (value: string) => value
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .toLowerCase()
    .replace(/([^/. ])[. ]+(?=\/|$)/g, "$1");
  const written = spell(path);
  return [written, posix.normalize(written), spell(win32.normalize(path))].some((spelling) => {
    const candidate = spelling.length > 1 && spelling.endsWith("/") ? spelling.slice(0, -1) : spelling;
    return WIN32_SYSTEM_TEMP.test(candidate)
      || candidate.endsWith(WIN32_PROFILE_TEMP_SEGMENT)
      || candidate.includes(`${WIN32_PROFILE_TEMP_SEGMENT}/`);
  });
}

export function forbiddenGeneratedPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  // Windows only, and before the host's own absoluteness test: a drive path is not absolute to a
  // POSIX `isAbsolute`, which is what lets this arm be exercised from any host by passing the
  // platform. Every other platform takes the lines below exactly as before.
  if (platform === "win32" && forbiddenWindowsTempPath(path)) return true;
  if (!isAbsolute(path)) return false;
  const written = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  // Judge the spelling as written AND with dot segments collapsed. Collapsing alone would be
  // unsound across a symlink: `/tmp/../Users/a` is lexically `/Users/a`, but with `/tmp` linked
  // to `/private/tmp` it is physically `/private/Users/a`. Either spelling matching refuses.
  return [written, posix.normalize(written)].some((spelling) => {
    let candidate = spelling.length > 1 && spelling.endsWith("/") ? spelling.slice(0, -1) : spelling;
    if (platform === "darwin") candidate = candidate.toLowerCase();
    if (TRANSIENT_ROOTS.some((root) => candidate === root || candidate.startsWith(`${root}/`))) return true;
    return candidate.endsWith(FLEET_CACHE_SEGMENT) || candidate.includes(`${FLEET_CACHE_SEGMENT}/`);
  });
}

/** The physical target when it differs from the written spelling; undefined when it cannot be resolved. */
function resolvedSpelling(token: string): string | undefined {
  if (!isAbsolute(token)) return undefined;
  try {
    const resolved = realpathSync(token);
    return resolved === token ? undefined : resolved;
  } catch {
    // Not on disk (yet), or unreadable: only the written spelling can be judged.
    return undefined;
  }
}

function assertGeneratedCommandIsPersistent(command: string, context: string, options: ConnectConfigOptions = {}): string {
  if (options.allowTransientPaths === true) return command;
  for (const token of splitShellWords(command)) {
    // The written spelling first, then where it really lands: a persistent-looking path that is a
    // symlink into a temp root would otherwise become the durable hook runtime all the same.
    const writtenIsTransient = forbiddenGeneratedPath(token);
    const resolved = writtenIsTransient ? undefined : resolvedSpelling(token);
    if (writtenIsTransient || (resolved !== undefined && forbiddenGeneratedPath(resolved))) {
      const shown = resolved === undefined ? token : `${token} (resolves to ${resolved})`;
      throw new Error(`${context} resolved to transient path ${shown}; refusing to write Serai hook/MCP wiring from /tmp, /var/folders, or .serai/cache/fleets. Run hub update from a persistent checkout or install the bundled hub binary.`);
    }
  }
  return command;
}

function safeHubCommand(args: string, options: ConnectConfigOptions = {}): string {
  return assertGeneratedCommandIsPersistent(hubCommand(args), args, options);
}

function safeHubHookCommand(args: string, options: ConnectConfigOptions = {}): string {
  return assertGeneratedCommandIsPersistent(hubHookCommand(args), args, options);
}

function assertMcpEntryIsPersistent(entry: { command: string; args: string[] }, context: string, options: ConnectConfigOptions = {}): void {
  assertGeneratedCommandIsPersistent([entry.command, ...entry.args].join(" "), context, options);
}

export function readTextIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function writeIfChanged(path: string, content: string, surface: string, reason: string): ConnectConfigResult {
  const existing = readTextIfExists(path);
  if (existing === content) return { surface, path, action: "skip-unchanged", reason: "already up to date" };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
  return { surface, path, action: "write", reason };
}

export function firstTomlTableIndex(lines: string[]): number {
  return tomlStatementLineIndices(lines).find((index) => /^\s*\[/.test(lines[index]!)) ?? lines.length;
}

export function upsertTomlRootKey(content: string, key: string, value: string): string {
  const lines = content.split(/\r?\n/);
  const firstTable = firstTomlTableIndex(lines);
  const root = lines.slice(0, firstTable);
  const rest = lines.slice(firstTable);
  const keyPattern = new RegExp(`^\\s*${key}\\s*=`);
  const index = tomlStatementLineIndices(root).find((index) => keyPattern.test(root[index]!));
  if (index !== undefined) root[index] = `${key} = ${value}`;
  else {
    if (rest.length === 0 && root.at(-1) === "") root.pop();
    root.push(`${key} = ${value}`);
  }
  return [...root, ...rest].join("\n").trimEnd() + "\n";
}

/** Locate statement lines without treating examples inside TOML strings as config. */
function tomlStatementLineIndices(lines: string[]): number[] {
  const indices: number[] = [];
  let multiline: string | undefined;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    if (!multiline) indices.push(lineIndex);
    let quote: string | undefined;
    for (let i = 0; i < line.length; i += 1) {
      if (multiline) {
        if (multiline === '"""' && line[i] === "\\") i += 1;
        else if (line.startsWith(multiline, i)) {
          // TOML permits one or two literal quotes immediately before the closing
          // triple quote. Consume the whole run so they cannot reopen a string
          // and turn a trailing comment into string content.
          const closingQuote = multiline[0]!;
          while (line[i + 1] === closingQuote) i += 1;
          multiline = undefined;
        }
      } else if (quote) {
        if (quote === '"' && line[i] === "\\") i += 1;
        else if (line[i] === quote) quote = undefined;
      } else if (line[i] === "#") {
        break;
      } else if (line[i] === '"' || line[i] === "'") {
        const delimiter = line[i]!.repeat(3);
        if (line.startsWith(delimiter, i)) {
          multiline = delimiter;
          i += 2;
        } else quote = line[i];
      }
    }
  }
  return indices;
}

export function upsertTomlTableKey(content: string, table: string, key: string, value: string): string {
  const lines = content.split(/\r?\n/);
  const header = `[${table}]`;
  const statementLines = tomlStatementLineIndices(lines);
  const tableLines = statementLines.filter((index) => /^\s*\[/.test(lines[index]!));
  const start = tableLines.find((index) => {
    const trimmed = lines[index]!.trim();
    // A comment after the closing bracket is valid TOML. Match the complete
    // header first so hashes inside quoted names and table prefixes stay distinct.
    return trimmed.startsWith(header) && /^[ \t]*(?:#.*)?$/.test(trimmed.slice(header.length));
  });
  if (start === undefined) return `${content.trimEnd()}\n\n${header}\n${key} = ${value}\n`;
  const end = tableLines.find((index) => index > start) ?? lines.length;
  const keyPattern = new RegExp(`^\\s*${key}\\s*=`);
  const keyIndex = statementLines.find((index) => index > start && index < end && keyPattern.test(lines[index]!));
  if (keyIndex !== undefined) lines[keyIndex] = `${key} = ${value}`;
  else lines.splice(end, 0, `${key} = ${value}`);
  return lines.join("\n").trimEnd() + "\n";
}

export function ensureCodexConfig(homeDir: string, options: ConnectConfigOptions = {}): ConnectConfigResult[] {
  const configPath = join(homeDir, ".codex", "config.toml");
  let config = readTextIfExists(configPath) ?? "";
  // approval_policy="on-request" is now hub-mediated, not theater (dogfood-recon
  // R12): the PermissionRequest hook below answers Codex's native approval prompt
  // with the hub's decision rather than leaving it to the user.
  config = upsertTomlRootKey(config, "approval_policy", '"on-request"');
  config = upsertTomlTableKey(config, "features", "hooks", "true");
  // R13: no [[skills.config]] block — the bootstrap skill installs under
  // ~/.agents/skills/, which Codex auto-discovers (user scope). Explicit
  // registration would be a redundant config dependency on the wrong path.
  // Register the Serai MCP server so Codex sessions can actually reach hub_* tools
  // (dogfood-recon R8). The entry writes command/args plus a non-secret surface
  // hint. The server uses that hint to bootstrap a short-lived SERAI_HUB_TOKEN from
  // ~/.serai/agent.codex.json at startup, without persisting a hub JWT in Codex
  // config.
  const mcpEntry = seraiMcpServerEntry(undefined, "codex");
  assertMcpEntryIsPersistent(mcpEntry, "codex MCP server", options);
  const mcpTable = `mcp_servers.${SERAI_MCP_SERVER_NAME}`;
  config = upsertTomlTableKey(config, mcpTable, "command", JSON.stringify(mcpEntry.command));
  config = upsertTomlTableKey(config, mcpTable, "args", JSON.stringify(mcpEntry.args));
  config = upsertTomlTableKey(config, `${mcpTable}.env`, "SERAI_MCP_SURFACE", JSON.stringify(mcpEntry.env?.SERAI_MCP_SURFACE ?? "codex"));
  // Codex shell commands do not inherit the MCP child's env table. Declare the
  // same surface at the shell policy layer so surface-less `hub` calls resolve
  // ~/.serai/agent.codex.json instead of a stale legacy agent.json. The table
  // helper merges this key without replacing any operator-owned variables.
  config = upsertTomlTableKey(config, "shell_environment_policy.set", "SERAI_INVOKING_SURFACE", '"codex"');

  const hooksPath = join(homeDir, ".codex", "hooks.json");
  const hooksJson = readJsonObject(hooksPath);
  const hooks = { ...(hooksJson.hooks as Record<string, unknown> | undefined) };
  // --harness (not --json) so SessionStart returns hookSpecificOutput.additionalContext
  // that Codex injects into the session, instead of a receipt blob Codex ignores
  // (dogfood-recon R9). Matcher covers every reinjection trigger Codex fires.
  hooks.SessionStart = mergeHookCommand(hooks.SessionStart, {
    matcher: "startup|resume|clear|compact",
    hooks: [{ type: "command", command: safeHubCommand("session-start --surface codex --harness", options) }]
  }, [hookCommandNeedle("hook-start", "--surface codex"), hookCommandNeedle("session-start", "--surface codex")]);
  hooks.UserPromptSubmit = mergeHookCommand(hooks.UserPromptSubmit, {
    hooks: [{ type: "command", command: safeHubHookCommand("hook-prompt --surface codex --harness", options) }]
  }, hookCommandNeedle("hook-prompt", "--surface codex"));
  // Binding gate: --harness makes the CLI emit a block (exit 2 + stderr) Codex honors, rather
  // than the advisory --json. Safe even if a Codex version ignores the signal - an allow emits
  // nothing (exit 0), so the worst case degrades to advisory instead of bricking the agent.
  hooks.PreToolUse = mergeHookCommand(hooks.PreToolUse, {
    matcher: ".*",
    hooks: [{ type: "command", command: safeHubHookCommand("hook-pretool --surface codex --harness", options) }]
  }, hookCommandNeedle("hook-pretool", "--surface codex"));
  // PermissionRequest fires when Codex's native approval system would prompt the user
  // (after PreToolUse). Routing it through the hub makes approval_policy="on-request"
  // real (dogfood-recon R7/R12): a hub-allowed tool returns allow so the user isn't
  // double-prompted; anything not hub-allowed returns deny so the gate holds.
  hooks.PermissionRequest = mergeHookCommand(hooks.PermissionRequest, {
    matcher: ".*",
    hooks: [{ type: "command", command: safeHubHookCommand("hook-permission-request --surface codex --harness", options) }]
  }, hookCommandNeedle("hook-permission-request", "--surface codex"));
  hooks.PostToolUse = mergeHookCommand(hooks.PostToolUse, {
    matcher: ".*",
    hooks: [{ type: "command", command: safeHubHookCommand("hook-posttool --surface codex --harness", options) }]
  }, hookCommandNeedle("hook-posttool", "--surface codex"));
  hooks.Stop = mergeHookCommand(hooks.Stop, {
    hooks: [{ type: "command", command: safeHubHookCommand("hook-stop --surface codex --harness", options) }]
  }, hookCommandNeedle("hook-stop", "--surface codex"));
  hooks.SessionEnd = mergeHookCommand(hooks.SessionEnd, {
    hooks: [{ type: "command", command: safeHubHookCommand("hook-session-end --surface codex --harness", options) }]
  }, hookCommandNeedle("hook-session-end", "--surface codex"));
  hooks.PreCompact = mergeHookCommand(hooks.PreCompact, {
    hooks: [{ type: "command", command: safeHubHookCommand("hook-precompact --surface codex --harness", options) }]
  }, hookCommandNeedle("hook-precompact", "--surface codex"));
  hooks.PostCompact = mergeHookCommand(hooks.PostCompact, {
    hooks: [{ type: "command", command: safeHubHookCommand("hook-postcompact --surface codex --harness", options) }]
  }, hookCommandNeedle("hook-postcompact", "--surface codex"));
  hooks.SubagentStart = mergeHookCommand(hooks.SubagentStart, {
    hooks: [{ type: "command", command: safeHubHookCommand("hook-subagent-start --surface codex --harness", options) }]
  }, hookCommandNeedle("hook-subagent-start", "--surface codex"));
  hooks.SubagentStop = mergeHookCommand(hooks.SubagentStop, {
    hooks: [{ type: "command", command: safeHubHookCommand("hook-subagent-stop --surface codex --harness", options) }]
  }, hookCommandNeedle("hook-subagent-stop", "--surface codex"));
  const hooksContent = `${JSON.stringify({ ...hooksJson, hooks }, null, 2)}\n`;

  return [
    writeIfChanged(configPath, config, "codex", "set Codex hooks feature, hub-mediated approval policy, and the serai MCP server"),
    writeIfChanged(hooksPath, hooksContent, "codex", "harness-artifacts-rewritten")
  ];
}

export function readJsonObject(path: string): Record<string, unknown> {
  const existing = readTextIfExists(path);
  if (!existing?.trim()) return {};
  const parsed = JSON.parse(existing) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${path}.`);
  }
  return parsed as Record<string, unknown>;
}

export function mergeHookCommand(existing: unknown, next: Record<string, unknown>, commandNeedle: string | readonly string[]): unknown[] {
  const list = Array.isArray(existing) ? existing : [];
  const nextJson = JSON.stringify(next);
  const needles = Array.isArray(commandNeedle) ? commandNeedle : [commandNeedle];
  const matchesNeedle = (item: unknown): boolean => {
    const itemJson = JSON.stringify(item);
    return needles.some((needle) => itemJson.includes(needle));
  };
  const needleMatches = list.filter((item) => matchesNeedle(item));
  // Already exactly one hub-owned entry and it is canonical → no-op (preserve byte order
  // so `writeIfChanged` stays a skip). Crucially we do NOT early-return when a canonical
  // entry merely *exists*: a stale `--json` duplicate can sit beside the canonical
  // `--harness` one, and the old `some(=== nextJson)` short-circuit left that dup
  // uncollapsed forever (it survived even `hub update`).
  if (needleMatches.length === 1 && JSON.stringify(needleMatches[0]) === nextJson) return list;
  // Otherwise drop every same-needle entry — stale legacy copies (`--json` instead of
  // `--harness`) and redundant duplicates alike — and append exactly one canonical entry.
  return [...list.filter((item) => !matchesNeedle(item)), next];
}

/**
 * One Claude Code hook handler with its HUBREV-P4 host `timeout` (seconds) from the per-event
 * budget table. Codex handlers stay timeout-free on purpose — see CANONICAL_HOOKS.
 */
function claudeHookHandler(command: string, event: HookBudgetEvent): { type: "command"; command: string; timeout: number } {
  return { type: "command", command, timeout: HOOK_EVENT_BUDGETS[event].harnessTimeoutSec };
}

export function ensureClaudeSettings(homeDir: string, options: ConnectConfigOptions = {}): ConnectConfigResult[] {
  const settingsPath = join(homeDir, ".claude", "settings.json");
  const settings = readJsonObject(settingsPath);
  const env = {
    ...(settings.env as Record<string, unknown> | undefined),
    SERAI_RUNTIME_MEDIUM: "claude-code"
  };
  const hooks = { ...(settings.hooks as Record<string, unknown> | undefined) };
  // SessionStart is a binding `command` hook (parity with Codex, dogfood-recon R2/B2). The old
  // `mcp_tool` form hardcoded `input: {}`, so its receipt landed under ws_demo instead of the
  // enrolled scope (R2), and connect-time verification ran a different, correctly-scoped path
  // that masked the bug (R2.5). The CLI reads .serai/config.json + ~/.serai/agent.json at fire
  // time, so the installed hook carries the enrolled scope (verification path == installed path)
  // and --harness returns hookSpecificOutput.additionalContext with the governance envelope (R9).
  hooks.SessionStart = mergeHookCommand(hooks.SessionStart, {
    matcher: "startup|resume|clear|compact",
    hooks: [claudeHookHandler(safeHubCommand("session-start --surface claude-code --harness", options), "SessionStart")]
  }, [hookCommandNeedle("hook-start", "--surface claude-code"), hookCommandNeedle("session-start", "--surface claude-code")]);
  hooks.UserPromptSubmit = mergeHookCommand(hooks.UserPromptSubmit, {
    hooks: [claudeHookHandler(safeHubHookCommand("hook-prompt --surface claude-code --harness", options), "UserPromptSubmit")]
  }, hookCommandNeedle("hook-prompt", "--surface claude-code"));
  // Matcher scopes the binding gate to the tools the posture classifier can act on:
  // local writes, shell/web egress, and external/governed MCP calls. Pure reads
  // (Read/Grep/Glob) are skipped - the classifier would fail-open allow them anyway.
  hooks.PreToolUse = mergeHookCommand(hooks.PreToolUse, {
    matcher: CLAUDE_CODE_PRETOOL_MATCHER,
    hooks: [claudeHookHandler(safeHubHookCommand("hook-pretool --surface claude-code --harness", options), "PreToolUse")]
  }, hookCommandNeedle("hook-pretool", "--surface claude-code"));
  hooks.PostToolUse = mergeHookCommand(hooks.PostToolUse, {
    matcher: CLAUDE_CODE_POSTTOOL_MATCHER,
    hooks: [claudeHookHandler(safeHubHookCommand("hook-posttool --surface claude-code --harness", options), "PostToolUse")]
  }, hookCommandNeedle("hook-posttool", "--surface claude-code"));
  hooks.Stop = mergeHookCommand(hooks.Stop, {
    hooks: [claudeHookHandler(safeHubHookCommand("hook-stop --surface claude-code --harness", options), "Stop")]
  }, hookCommandNeedle("hook-stop", "--surface claude-code"));
  hooks.PreCompact = mergeHookCommand(hooks.PreCompact, {
    hooks: [claudeHookHandler(safeHubHookCommand("hook-precompact --surface claude-code --harness", options), "PreCompact")]
  }, hookCommandNeedle("hook-precompact", "--surface claude-code"));
  hooks.PostCompact = mergeHookCommand(hooks.PostCompact, {
    hooks: [claudeHookHandler(safeHubHookCommand("hook-postcompact --surface claude-code --harness", options), "PostCompact")]
  }, hookCommandNeedle("hook-postcompact", "--surface claude-code"));
  return [
    writeIfChanged(
      settingsPath,
      `${JSON.stringify({ ...settings, env, hooks }, null, 2)}\n`,
      "claude-code",
      "registered Claude Code runtime marker + SessionStart context hook + binding PreToolUse/PostToolUse/Stop/PreCompact/PostCompact/UserPromptSubmit hooks"
    )
  ];
}

/**
 * Machine-global Hermes wiring may retain an actor identity hint, but project
 * scope is always resolved at hook runtime from payload cwd + repo config.
 */
export interface HermesConnectBinding {
  actorId?: string;
  /** Harness enforcement posture the runtime should assume: "binding" (default) or "advisory". */
  enforcement?: string;
}

const HERMES_RUNTIME_ATTESTATION_KEY_PATTERN = /^[0-9a-f]{64}$/;

export function isHermesRuntimeAttestationKey(value: unknown): value is string {
  return typeof value === "string" && HERMES_RUNTIME_ATTESTATION_KEY_PATTERN.test(value);
}

export function readHermesRuntimeAttestationKey(homeDir: string, options: HermesPathOptions = {}): string | undefined {
  const path = join(hermesHomeDir(homeDir, options), "serai.json");
  if (!existsSync(path)) return undefined;
  try {
    const key = readJsonObject(path).runtimeAttestationKey;
    return isHermesRuntimeAttestationKey(key) ? key : undefined;
  } catch {
    return undefined;
  }
}

function resolveHermesRuntimeAttestationKey(homeDir: string, options: HermesPathOptions = {}): string {
  return readHermesRuntimeAttestationKey(homeDir, options) ?? randomBytes(32).toString("hex");
}

function resolveHermesManagedSkillsOwnership(input: {
  contractPath: string;
  nativeConfig: string;
  externalRoot: string;
}): HermesManagedSkillsOwnership {
  if (existsSync(input.contractPath)) {
    const contract = readJsonObject(input.contractPath);
    const managed = contract.managedSkills;
    if (managed && typeof managed === "object" && !Array.isArray(managed)) {
      const record = managed as Record<string, unknown>;
      const previous = record.previousWriteApproval;
      const previousGovernorRequired = record.previousLifecycleGovernorRequired;
      const root = record.externalRoot;
      const preexisting = record.externalRootPreexisting;
      if (
        (previous === null || typeof previous === "boolean") &&
        (previousGovernorRequired === undefined || previousGovernorRequired === null || typeof previousGovernorRequired === "boolean") &&
        root === input.externalRoot &&
        typeof preexisting === "boolean"
      ) {
        return {
          previousWriteApproval: previous as boolean | null,
          previousLifecycleGovernorRequired: previousGovernorRequired === undefined
            ? null
            : previousGovernorRequired as boolean | null,
          externalRoot: root,
          externalRootPreexisting: preexisting as boolean
        };
      }
    }
  }
  const current = inspectHermesManagedSkillsConfig(input.nativeConfig);
  return {
    previousWriteApproval: current.writeApproval ?? null,
    previousLifecycleGovernorRequired: current.lifecycleGovernorRequired ?? null,
    externalRoot: input.externalRoot,
    externalRootPreexisting: current.externalDirs.includes(input.externalRoot)
  };
}

export function ensureHermesConfig(
  homeDir: string,
  binding: HermesConnectBinding = {},
  options: ConnectConfigOptions = {}
): ConnectConfigResult[] {
  const hermesHome = hermesHomeDir(homeDir, options);
  const hostCapabilities = inspectHermesHostCapabilities(homeDir, undefined, options);
  if (hostCapabilities.installed && !hostCapabilities.compatible) {
    throw new Error(formatHermesHostCapabilityFailure(hostCapabilities));
  }
  const nativeConfigPath = join(hermesHome, "config.yaml");
  const nativeConfigBefore = readTextIfExists(nativeConfigPath) ?? "";
  const mcpEntry = seraiMcpServerEntry(undefined, "hermes");
  assertMcpEntryIsPersistent(mcpEntry, "hermes MCP server", options);
  const contractPath = join(hermesHome, "serai.json");
  const runtimeAttestationKey = resolveHermesRuntimeAttestationKey(homeDir, options);
  const externalRoot = hermesHubSkillsRoot(homeDir);
  const managedSkills = resolveHermesManagedSkillsOwnership({
    contractPath,
    nativeConfig: nativeConfigBefore,
    externalRoot
  });
  const nativeConfig = updateHermesManagedConfig(nativeConfigBefore, mcpEntry, externalRoot);
  // Derive the recommended heartbeat cadence from the canonical connection contract so it
  // can never drift from agent-connectivity's hermes defaults.
  const contract = buildAgentConnectionContract({ surface: "hermes" });
  const heartbeatIntervalSeconds = contract.heartbeat.intervalSeconds ?? 60;
  const content = `${JSON.stringify({
    skillPath: join(hermesHome, "skills", "serai-agent-bootstrap"),
    surface: "hermes",
    authoritativeBoundary: "runtime-cwd-repo-config",
    // Identity is durable across repositories; scope is deliberately absent.
    // The hook payload cwd and nearest git-root-bounded .serai/config.json are
    // the sole project authority at runtime.
    identityHint: {
      actorId: binding.actorId
    },
    enforcement: binding.enforcement ?? "binding",
    runtimeAttestationKey,
    skills: {
      sessionStartGlobalPull: true,
      externalRoot,
      projectSkills: "fetch-only"
    },
    managedSkills,
    // Lifecycle + pre/post-tool hooks run in --harness mode so Hermes rides the same
    // binding posture engine as Codex/Claude Code (deny -> exit 2, ask -> exit 0 checkpoint).
    hooks: {
      sessionStart: safeHubCommand("session-start --surface hermes --harness --syncSkills", options),
      userPromptSubmit: safeHubHookCommand("hook-prompt --surface hermes --harness", options),
      preToolUse: safeHubHookCommand("hook-pretool --surface hermes --harness", options),
      postToolUse: safeHubHookCommand("hook-posttool --surface hermes --harness", options),
      preCompact: safeHubHookCommand("hook-precompact --surface hermes --harness", options),
      postCompact: safeHubHookCommand("hook-postcompact --surface hermes --harness", options),
      stop: safeHubHookCommand("hook-stop --surface hermes --harness", options),
      heartbeat: safeHubCommand("agent-heartbeat --surface hermes --presence online --json", options)
    },
    heartbeat: { enabled: contract.heartbeat.recommended, intervalSeconds: heartbeatIntervalSeconds }
  }, null, 2)}\n`;
  // All config parsing and command-path validation above is side-effect free.
  // Install only after it succeeds so an unsupported user YAML shape or unsafe
  // transient command cannot leave a half-connected plugin behind.
  const pluginResult = installHermesPlugin(homeDir, options);
  const nativeConfigResult = writeIfChanged(nativeConfigPath, nativeConfig, "hermes", "enabled the managed Hermes plugin, write approval, external Hub skill root, and serai MCP server");
  const contractResult = writeIfChanged(contractPath, content, "hermes", "registered project-neutral Hermes runtime contract with actor identity hint and private runtime attestation key");
  chmodSync(contractPath, 0o600);
  return [
    pluginResult,
    nativeConfigResult,
    contractResult
  ];
}

export function applyConnectConfigs(
  homeDir: string,
  surfaces: string[],
  hermesBinding: HermesConnectBinding = {},
  options: ConnectConfigOptions = {}
): ConnectConfigResult[] {
  const results: ConnectConfigResult[] = [];
  if (surfaces.includes("codex")) results.push(...ensureCodexConfig(homeDir, options));
  if (surfaces.includes("claude-code")) {
    results.push(...ensureClaudeSettings(homeDir, options));
    // The SessionStart hook above points at an MCP server named "serai"; register
    // it so the hook resolves instead of failing on an unknown server.
    results.push(ensureClaudeMcpServer(homeDir));
  }
  if (surfaces.includes("hermes")) results.push(...ensureHermesConfig(homeDir, hermesBinding, options));
  if (surfaces.includes("flowly")) results.push(ensureFlowlyMcpServer(homeDir, options));
  return results;
}
