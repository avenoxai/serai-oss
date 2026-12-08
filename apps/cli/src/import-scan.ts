import type { FlowlyPathOptions } from "./skill-roots.js";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs";
import { basename, dirname, join } from "node:path";
import { nestedSubSkills, skillInstallRelativeDir, parseCodexConfig, type ImportSurface, type ScannedMcpServer, type ScannedSkill } from "@serai/core";
import { skillScanRootForSurface } from "./installed-skill-paths.js";
import { readSkillLayout, skillsRootForSurface } from "./skill-roots.js";

// The presence-only probe the installed hook runs on every prompt lives in the
// dependency-light `installed-skill-paths.ts`; re-exported so `hub import`, sync-skills and
// session-start callers keep one entry point.
export {
  listInstalledSkillPathsForSurface,
  listInstalledSkillSlugsForSurface,
  skillScanRootForSurface
} from "./installed-skill-paths.js";

/**
 * Filesystem scanners for `hub import`. ALWAYS take an injected `homeDir` (never
 * os.homedir()) so tests point at a temp fixture and never read the operator's
 * real ~/.claude / ~/.codex. Read-only and lenient: a missing or broken file
 * yields nothing, never a throw.
 *
 * Symlinks matter here: ~/.claude/skills entries symlink into the repo
 * .agents/skills tree, and ~/.codex/skills/public symlinks into ~/.claude/skills,
 * so the same skill body appears under several roots. We resolve realpath and
 * dedupe on it (onboard.ts walk() is symlink-blind and would miss/double-count).
 */

// We never re-import Serai's own MCP server entry (hub connect writes it).
const SERAI_MCP_SERVER_NAME = "serai";

function readTextLenient(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function readJsonObjectLenient(path: string): Record<string, unknown> | undefined {
  const raw = readTextLenient(path);
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.map((item) => (typeof item === "string" ? item : String(item))) : undefined;
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isObject(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (typeof inner === "string") out[key] = inner;
    else if (typeof inner === "number" || typeof inner === "boolean") out[key] = String(inner);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function isWithinDir(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

function supportSymlinkFindings(skillDir: string): Array<{ kind: "symlink-escape"; severity: "block"; detail: string }> {
  const findings: Array<{ kind: "symlink-escape"; severity: "block"; detail: string }> = [];
  let skillRealDir: string;
  try {
    skillRealDir = realpathSync(skillDir);
  } catch {
    return findings;
  }
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      try {
        const stat = lstatSync(full);
        if (stat.isSymbolicLink()) {
          const resolved = realpathSync(full);
          if (!isWithinDir(resolved, skillRealDir)) {
            findings.push({
              kind: "symlink-escape",
              severity: "block",
              detail: `${full} resolves outside ${skillDir}`
            });
          }
        }
        if (entry.isDirectory()) walk(full);
      } catch {
        continue;
      }
    }
  };
  for (const supportDir of ["references", "templates", "scripts", "assets"]) walk(join(skillDir, supportDir));
  return findings;
}

function readSkillFile(surface: ImportSurface, dirName: string, skillMdPath: string, category?: string): ScannedSkill | undefined {
  try {
    const rawBody = readFileSync(skillMdPath, "utf8");
    const realpath = realpathSync(skillMdPath);
    return {
      surface,
      dirName,
      ...(category ? { category } : {}),
      sourcePath: skillMdPath,
      realpath,
      rawBody,
      filesystemFindings: supportSymlinkFindings(dirname(skillMdPath))
    };
  } catch {
    return undefined;
  }
}

/** Each immediate `<root>/<name>/SKILL.md` (presence-based; follows symlinks). */
function enumerateSkillRoot(root: string, surface: ImportSurface): ScannedSkill[] {
  const out: ScannedSkill[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const skillMd = join(root, entry.name, "SKILL.md");
    if (!existsSync(skillMd)) continue; // follows symlinked skill dirs
    const scanned = readSkillFile(surface, entry.name, skillMd);
    if (scanned) out.push(scanned);
  }
  return out;
}

/** Hermes supports both `<root>/<skill>/SKILL.md` and `<root>/<category>/<skill>/SKILL.md`. */
function enumerateHermesRoot(root: string): ScannedSkill[] {
  const out: ScannedSkill[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const depthOneSkillMd = join(root, entry.name, "SKILL.md");
    if (existsSync(depthOneSkillMd)) {
      const scanned = readSkillFile("hermes", entry.name, depthOneSkillMd);
      if (scanned) out.push(scanned);
      continue;
    }
    const categoryDir = join(root, entry.name);
    let skills: Dirent[];
    try {
      skills = readdirSync(categoryDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const skill of skills) {
      if (skill.name.startsWith(".")) continue;
      const skillMd = join(categoryDir, skill.name, "SKILL.md");
      if (!existsSync(skillMd)) continue;
      const scanned = readSkillFile("hermes", skill.name, skillMd, entry.name);
      if (scanned) out.push(scanned);
    }
  }
  return out;
}

/** Scan one explicit root using the same bounded rules as the surface importer. */
export function scanSkillRoot(root: string, surface: ImportSurface): ScannedSkill[] {
  return surface === "hermes" ? enumerateHermesRoot(root) : enumerateSkillRoot(root, surface);
}

/** Codex registers skills explicitly via [[skills.config]] {path,enabled}; import only the enabled ones. */
function enabledCodexConfigSkills(homeDir: string): ScannedSkill[] {
  const out: ScannedSkill[] = [];
  const raw = readTextLenient(join(homeDir, ".codex", "config.toml"));
  if (!raw) return out;
  for (const entry of parseCodexConfig(raw).skillsConfig) {
    if (!entry.enabled) continue;
    let skillMd = entry.path;
    let dirName: string;
    try {
      if (existsSync(skillMd) && statSync(skillMd).isDirectory()) {
        dirName = basename(skillMd);
        skillMd = join(skillMd, "SKILL.md");
      } else {
        dirName = basename(dirname(skillMd));
      }
    } catch {
      continue;
    }
    if (!existsSync(skillMd)) continue;
    const scanned = readSkillFile("codex", dirName, skillMd);
    if (scanned) out.push(scanned);
  }
  return out;
}

export function scanImportableSkills(homeDir: string, surface?: ImportSurface, options: FlowlyPathOptions & { includeLegacyLayout?: boolean } = {}): ScannedSkill[] {
  const wantClaude = !surface || surface === "claude-code";
  const wantCodex = !surface || surface === "codex";
  const wantHermes = !surface || surface === "hermes";
  const wantFlowly = !surface || surface === "flowly";
  const wantOpenClaw = !surface || surface === "openclaw";
  const out: ScannedSkill[] = [];
  const seen = new Set<string>();
  const add = (skill: ScannedSkill | undefined): void => {
    if (!skill || seen.has(skill.realpath)) return;
    seen.add(skill.realpath);
    out.push(skill);
  };

  if (wantClaude) {
    const root = skillScanRootForSurface(homeDir, "claude-code"); // ~/.claude/skills
    if (root) for (const skill of enumerateSkillRoot(root, "claude-code")) add(skill);
  }
  if (wantCodex) {
    const agentsRoot = skillScanRootForSurface(homeDir, "codex"); // ~/.agents/skills (auto-discovery)
    if (agentsRoot) for (const skill of enumerateSkillRoot(agentsRoot, "codex")) add(skill);
    for (const skill of enabledCodexConfigSkills(homeDir)) add(skill); // ~/.codex registry
  }
  if (!surface) {
    for (const skill of enumerateSkillRoot(join(homeDir, ".agents", "skills"), "codex")) add(skill);
  }
  if (wantHermes) {
    const root = skillScanRootForSurface(homeDir, "hermes");
    if (root) for (const skill of enumerateHermesRoot(root)) add(skill);
  }
  if (wantFlowly) {
    const root = skillScanRootForSurface(homeDir, "flowly", options); // active profile's skills/
    if (root) for (const skill of enumerateSkillRoot(root, "flowly")) add(skill);
  }
  // Only the manifest's bounded nested domain set is an additional install root.
  // Do not recursively discover arbitrary SKILL.md files in support directories.
  const layout = readSkillLayout(homeDir);
  if (layout === "nested" || options.includeLegacyLayout) {
    for (const installedSurface of ["claude-code", "codex", "hermes", "flowly"] as const) {
      if (surface && surface !== installedSurface) continue;
      const root = skillsRootForSurface(homeDir, installedSurface, options);
      if (!root) continue;
      for (const slug of nestedSubSkills()) {
        // During reverse migration pull must see a surviving nested file. If both
        // copies exist, retain the selected flat destination and preserve the leftover.
        if (layout === "flat" && out.some((skill) => skill.surface === installedSurface && skill.dirName === slug)) continue;
        const skillMd = join(root, skillInstallRelativeDir(slug, "nested"), "SKILL.md");
        if (existsSync(skillMd)) add(readSkillFile(installedSurface, slug, skillMd));
      }
    }
  }
  if (wantOpenClaw) {
    const root = skillScanRootForSurface(homeDir, "openclaw");
    if (root) for (const skill of enumerateSkillRoot(root, "openclaw")) add(skill);
  }
  return out;
}

/**
 * Skills materialized on disk inside a BOUND REPO's `.agents/skills/<slug>/SKILL.md`
 * (repo-local procedural memory the operator committed alongside the code, NOT registered
 * in the hub). Unlike the homeDir scanners above, the root is the repository checkout, so a
 * fleet-lane / detached-worktree session whose repo skills are not symlinked into ~/.claude
 * still resolves them — the exact gap that made a legitimately-loaded repo skill's closeout
 * verdict get dropped as an "unknown skill slug". Read-only and lenient: a missing tree
 * yields nothing, never a throw.
 */
export function scanRepoLocalSkills(repoRoot: string): ScannedSkill[] {
  return enumerateSkillRoot(join(repoRoot, ".agents", "skills"), "codex");
}

function claudeServerToRaw(value: Record<string, unknown>): ScannedMcpServer["raw"] {
  return {
    type: asString(value.type),
    command: asString(value.command),
    args: asStringArray(value.args),
    url: asString(value.url),
    env: asStringRecord(value.env),
    headers: asStringRecord(value.headers)
  };
}

export function scanImportableMcpServers(homeDir: string, surface?: ImportSurface): ScannedMcpServer[] {
  const wantClaude = !surface || surface === "claude-code";
  const wantCodex = !surface || surface === "codex";
  const out: ScannedMcpServer[] = [];

  if (wantClaude) {
    const claudeJson = readJsonObjectLenient(join(homeDir, ".claude.json"));
    const servers = isObject(claudeJson?.mcpServers) ? (claudeJson.mcpServers as Record<string, unknown>) : {};
    for (const [name, value] of Object.entries(servers)) {
      if (name === SERAI_MCP_SERVER_NAME || !isObject(value)) continue;
      out.push({ surface: "claude-code", name, raw: claudeServerToRaw(value) });
    }
  }
  if (wantCodex) {
    const raw = readTextLenient(join(homeDir, ".codex", "config.toml"));
    if (raw) {
      for (const [name, server] of Object.entries(parseCodexConfig(raw).mcpServers)) {
        if (name === SERAI_MCP_SERVER_NAME) continue;
        out.push({
          surface: "codex",
          name,
          raw: { command: server.command, args: server.args, url: server.url, env: server.env, headers: server.headers }
        });
      }
    }
  }
  return out;
}
