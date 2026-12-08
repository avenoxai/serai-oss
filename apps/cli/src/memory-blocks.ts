import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { hermesHomeDir, type HermesPathOptions } from "./skill-roots.js";

// Per Decision 14 / Section 15.4 of `reports/onboardingwizard.md`:
// when `hub connect <surface>` runs, plant a sentinel-bracketed block into the
// surface's own memory file telling the agent that the project is connected to
// Serai and that the `serai-agent-bootstrap` router skill must be loaded before
// meaningful work. The block is idempotent (we update between sentinels rather
// than appending), surface-aware (CLAUDE.md vs AGENTS.md vs SOUL.md vs a Cursor
// `.mdc` rule), and reversible (`hub disconnect` strips it cleanly).

export const SERAI_BLOCK_START = "<!-- serai:start -->";
export const SERAI_BLOCK_END = "<!-- serai:end -->";

export type MemoryFileFormat = "md" | "mdc";

export interface MemoryTarget {
  /** Absolute path to the memory file. */
  path: string;
  /** File format — drives frontmatter handling for `.mdc` cursor rules. */
  format: MemoryFileFormat;
  /** Surface-stable identifier so a writer can correlate target → outcome. */
  label: string;
}

export type UpsertAction = "create" | "update" | "skip-unchanged" | "skip-symlink";

export interface UpsertResult {
  action: UpsertAction;
  path: string;
}

export type RemoveAction = "removed" | "absent" | "skip-symlink";

export interface RemoveResult {
  action: RemoveAction;
  path: string;
}

const SENTINEL_BLOCK_RE = new RegExp(
  `${escapeRegExp(SERAI_BLOCK_START)}[\\s\\S]*?${escapeRegExp(SERAI_BLOCK_END)}`,
  "m"
);
const SENTINEL_BLOCK_RE_GLOBAL = new RegExp(
  `${escapeRegExp(SERAI_BLOCK_START)}[\\s\\S]*?${escapeRegExp(SERAI_BLOCK_END)}`,
  "gm"
);
const SENTINEL_BLOCK_WITH_TERMINATOR_RE_GLOBAL = new RegExp(
  `${escapeRegExp(SERAI_BLOCK_START)}[\\s\\S]*?${escapeRegExp(SERAI_BLOCK_END)}(?:\\r?\\n)?`,
  "g"
);
const CREATED_MARKER_SUFFIX = ".serai-created";

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function createdMarkerPath(filePath: string): string {
  return `${filePath}${CREATED_MARKER_SUFFIX}`;
}

function isSymlink(filePath: string): boolean {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

function markCreated(filePath: string): void {
  writeFileSync(createdMarkerPath(filePath), "serai-created-memory-block\n", "utf8");
}

function wasCreatedBySerai(filePath: string): boolean {
  return existsSync(createdMarkerPath(filePath)) && !isSymlink(createdMarkerPath(filePath));
}

function clearCreatedMarker(filePath: string): void {
  const marker = createdMarkerPath(filePath);
  if (existsSync(marker) && !isSymlink(marker)) unlinkSync(marker);
}

/** The file Hermes loads its persona from (`agent/context_file_sources.py`: `home / "SOUL.md"`). */
export const HERMES_SOUL_FILE = "SOUL.md";
/** The name connect wrote before issue #250. Still owned: migrated on connect, cleaned on disconnect. */
export const HERMES_LEGACY_SOUL_FILE = "Soul.md";

export type HermesSoulMigrationAction =
  /** No legacy entry (or no Hermes home): nothing to do. */
  | "none"
  /** `Soul.md` was the only entry and is now named `SOUL.md` (content untouched). */
  | "renamed"
  /** Two distinct files with identical bytes: the redundant legacy copy was removed. */
  | "removed-duplicate"
  /** Two distinct files that differ: `SOUL.md` wins, the legacy file is left exactly as it was. */
  | "kept-both"
  /** The legacy entry is a symlink; never renamed or followed. */
  | "skip-symlink";

export interface HermesSoulMigrationResult {
  action: HermesSoulMigrationAction;
  path: string;
  legacyPath: string;
}

/**
 * The REAL directory entries, case-exact. `existsSync("Soul.md")` is true for a file named
 * `SOUL.md` on a case-insensitive filesystem (macOS default), so name-based probes cannot tell
 * one file from two — only the directory listing can.
 */
function directoryEntryNames(dir: string): Set<string> {
  try {
    return new Set(readdirSync(dir));
  } catch {
    return new Set();
  }
}

/**
 * True when a legacy `Soul.md` exists as its OWN directory entry beside `SOUL.md` — only
 * possible on a case-sensitive filesystem. Doctor reports it; disconnect cleans it.
 */
export function hermesLegacySoulPath(hermesHome: string): string | undefined {
  const names = directoryEntryNames(hermesHome);
  return names.has(HERMES_LEGACY_SOUL_FILE) && names.has(HERMES_SOUL_FILE)
    ? join(hermesHome, HERMES_LEGACY_SOUL_FILE)
    : undefined;
}

function renameCasePreserving(from: string, to: string): void {
  // A direct `Soul.md` -> `SOUL.md` rename is a case-only rename on a case-insensitive
  // filesystem; hop through a unique name so every platform records the new casing.
  const hop = `${to}.serai-rename-${process.pid}`;
  renameSync(from, hop);
  renameSync(hop, to);
}

/**
 * Move an existing install from `Soul.md` to `SOUL.md` without losing data (issue #250).
 *
 *  - only `Soul.md` exists (either filesystem kind; on a case-insensitive one this is "the same
 *    file, wrong casing"): rename it, and carry the `.serai-created` ownership marker along;
 *  - both exist as distinct files and differ: keep `SOUL.md`, leave `Soul.md` untouched (the
 *    doctor reports it, disconnect strips the block Serai owns in it);
 *  - both exist and are byte-identical: drop the redundant legacy copy and its marker;
 *  - a symlinked legacy entry is never renamed or followed.
 */
export function migrateHermesSoulFile(hermesHome: string): HermesSoulMigrationResult {
  const path = join(hermesHome, HERMES_SOUL_FILE);
  const legacyPath = join(hermesHome, HERMES_LEGACY_SOUL_FILE);
  const names = directoryEntryNames(hermesHome);
  if (!names.has(HERMES_LEGACY_SOUL_FILE)) return { action: "none", path, legacyPath };
  if (isSymlink(legacyPath)) return { action: "skip-symlink", path, legacyPath };
  const legacyMarker = createdMarkerPath(legacyPath);
  const legacyMarkerOwned = names.has(`${HERMES_LEGACY_SOUL_FILE}${CREATED_MARKER_SUFFIX}`) && !isSymlink(legacyMarker);

  if (!names.has(HERMES_SOUL_FILE)) {
    renameCasePreserving(legacyPath, path);
    if (legacyMarkerOwned && !names.has(`${HERMES_SOUL_FILE}${CREATED_MARKER_SUFFIX}`)) {
      renameCasePreserving(legacyMarker, createdMarkerPath(path));
    }
    return { action: "renamed", path, legacyPath };
  }

  if (isSymlink(path) || !readFileSync(legacyPath).equals(readFileSync(path))) {
    return { action: "kept-both", path, legacyPath };
  }
  unlinkSync(legacyPath);
  if (legacyMarkerOwned) unlinkSync(legacyMarker);
  return { action: "removed-duplicate", path, legacyPath };
}

/**
 * Files the Serai sentinel block should be planted into for a given surface.
 * Returns `[]` for surfaces with no on-disk memory file (e.g. `mcp` — the MCP
 * server's `hub_get_agent_first_contract` tool covers that surface).
 *
 * `homeDir` is the user's home directory ($HOME or --homeDir override);
 * `repoRoot` is the project root (defaults to `cwd` for the CLI).
 */
export function surfaceMemoryFiles(
  homeDir: string,
  repoRoot: string,
  surface: string,
  options: HermesPathOptions = {}
): MemoryTarget[] {
  switch (surface) {
    case "claude-code":
      // Project-level memory is the primary surface; the optional global
      // CLAUDE.md is only planted into a home that already has `~/.claude`.
      return [
        { path: resolve(repoRoot, "CLAUDE.md"), format: "md", label: "claude-code:project" },
        ...(existsSync(join(homeDir, ".claude"))
          ? [{ path: join(homeDir, ".claude", "CLAUDE.md"), format: "md" as MemoryFileFormat, label: "claude-code:global" }]
          : [])
      ];
    case "codex":
      return [
        { path: resolve(repoRoot, "AGENTS.md"), format: "md", label: "codex:project" }
      ];
    case "hermes":
      // Project authority remains repository-local. Hermes may also read the
      // machine-global Soul, but that target receives only the conditional
      // installation note (see memoryBodyForTarget), never connected-project prose.
      // Hermes loads `<HERMES_HOME>/SOUL.md` — upper case. The file used to be written as
      // `Soul.md`, which only worked on case-insensitive filesystems (issue #250).
      return [
        { path: resolve(repoRoot, "agent.md"), format: "md", label: "hermes:project" },
        ...(existsSync(hermesHomeDir(homeDir, options))
          ? [{ path: join(hermesHomeDir(homeDir, options), HERMES_SOUL_FILE), format: "md" as MemoryFileFormat, label: "hermes:soul" }]
          : [])
      ];
    case "cursor":
      return [
        { path: resolve(repoRoot, ".cursor", "rules", "serai.mdc"), format: "mdc", label: "cursor:rule" }
      ];
    case "mcp":
      return [];
    default:
      return [];
  }
}

const MDC_FRONTMATTER = [
  "---",
  "description: Serai onboarding context (router skill + session contract)",
  "globs: **/*",
  "---",
  ""
].join("\n");

function sentinelBlock(body: string): string {
  const trimmed = body.trim();
  return `${SERAI_BLOCK_START}\n${trimmed}\n${SERAI_BLOCK_END}`;
}

/**
 * Plant (or refresh) the Serai sentinel block in `filePath`.
 *
 *   - If the file doesn't exist, create it with the block (plus mdc
 *     frontmatter for cursor rules).
 *   - If the file exists and already contains a sentinel block, replace its
 *     contents with `body` and report `update` (or `skip-unchanged` when the
 *     content hash is identical — same equality check as
 *     `apps/cli/src/index.ts:writeIfChanged`).
 *   - If the file exists without a sentinel block, append the block with a
 *     blank line buffer so the existing prose is preserved.
 */
export function upsertSeraiBlock(
  filePath: string,
  body: string,
  format: MemoryFileFormat = "md"
): UpsertResult {
  const block = sentinelBlock(body);

  if (isSymlink(filePath)) return { action: "skip-symlink", path: filePath };

  if (!existsSync(filePath)) {
    const initial = format === "mdc"
      ? `${MDC_FRONTMATTER}${block}\n`
      : `${block}\n`;
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, initial, "utf8");
    markCreated(filePath);
    return { action: "create", path: filePath };
  }

  const existing = readFileSync(filePath, "utf8");
  if (SENTINEL_BLOCK_RE.test(existing)) {
    let kept = false;
    // Only the sentinel ranges belong to Serai. Whitespace elsewhere may be
    // meaningful authored content, including literal text inside fenced blocks.
    const next = existing.replace(SENTINEL_BLOCK_RE_GLOBAL, () => {
      if (kept) return "";
      kept = true;
      return block;
    });
    if (next === existing) return { action: "skip-unchanged", path: filePath };
    writeFileSync(filePath, next, "utf8");
    return { action: "update", path: filePath };
  }

  // No sentinels yet — append the block, separated by a blank line so prose
  // above doesn't collapse against it. For .mdc rules without frontmatter we
  // do NOT inject the frontmatter on append (would silently rewrite an
  // existing handwritten rule's header); leave that to the create path.
  const separator = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  const next = `${existing}${separator}${block}\n`;
  writeFileSync(filePath, next, "utf8");
  return { action: "update", path: filePath };
}

/**
 * Strip only the Serai sentinel ranges from `filePath`, preserving authored
 * content and whitespace outside them. Removes the file entirely only when Serai created
 * it and the block was the only content (or only content beyond `.mdc` frontmatter).
 * The line terminator emitted after every managed block is removed with it so repeated
 * disconnect/reconnect cycles do not grow stray padding.
 */
export function removeSeraiBlock(filePath: string): RemoveResult {
  if (!existsSync(filePath)) return { action: "absent", path: filePath };
  if (isSymlink(filePath)) return { action: "skip-symlink", path: filePath };
  const existing = readFileSync(filePath, "utf8");
  if (!SENTINEL_BLOCK_RE.test(existing)) return { action: "absent", path: filePath };

  // Every write path emits the terminator immediately following a managed block. Remove that
  // owned byte sequence too, while preserving all preceding separators and authored content.
  const next = existing.replace(SENTINEL_BLOCK_WITH_TERMINATOR_RE_GLOBAL, "");

  // Only our exact generated Cursor header is disposable. Arbitrary YAML or
  // Markdown horizontal rules can contain user edits, even in a file we created.
  // The sidecar proves file ownership, not ownership of every later addition.
  const generatedHeader = extname(filePath) === ".mdc" && next.startsWith(MDC_FRONTMATTER);
  const stripped = (generatedHeader ? next.slice(MDC_FRONTMATTER.length) : next).trim();
  if (stripped.length === 0 && wasCreatedBySerai(filePath)) {
    unlinkSync(filePath);
    clearCreatedMarker(filePath);
    return { action: "removed", path: filePath };
  }

  writeFileSync(filePath, next, "utf8");
  clearCreatedMarker(filePath);
  return { action: "removed", path: filePath };
}

const TEMPLATE_REL_PATH = ".agents/skills/serai-agent-bootstrap/templates/memory-block.md";
const ROUTER_SKILL_REL_PATH = ".agents/skills/serai-agent-bootstrap/SKILL.md";

/**
 * The one substitution the connected doctrine body carries. W-41-11: the roster size used to be a
 * hand-typed literal in five places (the template, CLAUDE.md, AGENTS.md, the untracked root
 * `agent.md`, and two router reference files) and had already rotted to "16" while the router table
 * listed 17 — so `hub connect` planted a block that miscounted the skills it told the agent to
 * load. It is now DERIVED from the canonical router table at plant time.
 */
export const SUB_SKILL_COUNT_PLACEHOLDER = "{{SUB_SKILL_COUNT}}";

/** Any `{{TOKEN}}` left in a rendered body — an unresolved placeholder must never reach a file. */
const UNRESOLVED_PLACEHOLDER_RE = /\{\{[A-Z0-9_]+\}\}/g;

/**
 * Count the domain sub-skills the router actually routes to: one table row per
 * `| [`serai-<slug>`](...)` line in `.agents/skills/serai-agent-bootstrap/SKILL.md`. The closeout
 * skill `serai-skill-forge` is deliberately NOT a row there (it is mandatory, not on-demand), so
 * the row count is the roster the doctrine body means.
 *
 * Fail-closed, exactly like `readMemoryBlockBody`: a missing router file or an unparseable table is
 * a real determinism bug, and planting a silently wrong number is worse than refusing to plant.
 */
export function routerSubSkillCount(templateRoot: string): number {
  const skillPath = resolve(templateRoot, ROUTER_SKILL_REL_PATH);
  let raw: string;
  try {
    raw = readFileSync(skillPath, "utf8");
  } catch (error) {
    throw new Error(
      `Serai router skill not found at ${skillPath}. The memory-block roster count is derived from ` +
        `its sub-skill table, so it cannot be rendered without it. (${(error as Error).message})`
    );
  }
  const count = (raw.match(/^\| \[`serai-[a-z0-9-]+`\]\(/gm) ?? []).length;
  if (count === 0) {
    throw new Error(
      `Serai router skill at ${skillPath} has no sub-skill table rows, so the memory-block roster ` +
        `count cannot be derived.`
    );
  }
  return count;
}

/**
 * Resolve the doctrine placeholders in a template body. A template with no placeholder renders
 * unchanged (fixtures and older checkouts), but a body that still carries ANY `{{TOKEN}}` after
 * substitution is refused rather than written into a user's memory file.
 */
export function renderMemoryBlockBody(body: string, templateRoot: string): string {
  const rendered = body.includes(SUB_SKILL_COUNT_PLACEHOLDER)
    ? body.replaceAll(SUB_SKILL_COUNT_PLACEHOLDER, String(routerSubSkillCount(templateRoot)))
    : body;
  const unresolved = rendered.match(UNRESOLVED_PLACEHOLDER_RE);
  if (unresolved) {
    throw new Error(
      `Serai memory-block template left unresolved placeholders: ${[...new Set(unresolved)].join(", ")}.`
    );
  }
  return rendered;
}

/**
 * Resolve the memory-block body from the single canonical source: the
 * router-owned template at
 * `<repoRoot>/.agents/skills/serai-agent-bootstrap/templates/memory-block.md`.
 * Fail-closed — there is intentionally NO hardcoded fallback: a second copy of
 * the body would fork the harness `bundleVersion` hash across machines (one with
 * the template, one without). `hub connect`/`update` always run from a checkout
 * that carries the template; a missing template is a real determinism bug and
 * must surface, not be silently papered over.
 */
export function readMemoryBlockBody(repoRoot: string): string {
  const templatePath = resolve(repoRoot, TEMPLATE_REL_PATH);
  let raw: string;
  try {
    raw = readFileSync(templatePath, "utf8");
  } catch (error) {
    throw new Error(
      `Serai memory-block template not found at ${templatePath}. ` +
        `Run from a Serai checkout, or pass a valid repo/template root. ` +
        `(${(error as Error).message})`
    );
  }
  // Templates are sometimes wrapped in their own sentinels; strip them so we
  // don't end up with nested `<!-- serai:start -->` markers. Placeholders are then
  // resolved from the same checkout, so the planted bytes are the rendered projection —
  // the harness manifest hashes exactly what a memory file receives.
  const body = raw.replace(SERAI_BLOCK_START, "").replace(SERAI_BLOCK_END, "").trim();
  return renderMemoryBlockBody(body, repoRoot);
}

/**
 * The block planted into the user-global `~/.claude/CLAUDE.md`. Unlike the repo-local
 * block — which asserts the project IS connected and tells the agent to load the
 * `serai-agent-bootstrap` router — the global file's hooks fire in EVERY repo on the
 * machine, so a "this project is connected" body there falsely tells agents in unrelated
 * repos that they are governed by Serai (unbound-repo-ux-v1). The global note is therefore
 * conditional and non-binding, and intentionally NOT the determinism-sensitive router body
 * (it must never feed the harness bundleVersion hash).
 */
export const GLOBAL_CLAUDE_MEMORY_BODY = [
  "## Serai (machine-global note)",
  "",
  "Serai is installed globally on this machine, so its hooks and this note appear in every repo.",
  "**Serai is active only in a repo that contains `.serai/config.json`.** In any other directory,",
  "do not run `hub` commands or load the `serai-agent-bootstrap` skill — that repo is unbound and",
  "Serai stays silent there. To govern the current repo run `hub connect`; to silence Serai in it",
  "permanently run `hub connect --never`."
].join("\n");

/**
 * Global Claude and Hermes memory targets use the conditional installation
 * note; repository-local targets use the connected router body. Exported so
 * the harness manifest hashes the same bytes the writer produces.
 */
export function memoryBodyForTarget(label: string, connectedBody: string): string {
  return label === "claude-code:global" || label === "hermes:soul"
    ? GLOBAL_CLAUDE_MEMORY_BODY
    : connectedBody;
}
export function isProjectMemoryTarget(target: Pick<MemoryTarget, "label">): boolean {
  return target.label !== "claude-code:global" && target.label !== "hermes:soul";
}

export interface MemoryBlockApplyResult {
  surface: string;
  label: string;
  path: string;
  action: UpsertAction;
}

/**
 * Apply the Serai sentinel block to every memory file owned by the given
 * surfaces. Returns one result per (surface, file) pair. Surfaces with no
 * on-disk memory (e.g. `mcp`) yield no entries.
 */
export function applyConnectMemoryBlocks(
  homeDir: string,
  repoRoot: string,
  surfaces: readonly string[],
  templateRoot = repoRoot,
  options: { skipPaths?: readonly string[]; includeProjectTargets?: boolean } & HermesPathOptions = {}
): MemoryBlockApplyResult[] {
  const body = readMemoryBlockBody(templateRoot);
  const out: MemoryBlockApplyResult[] = [];
  for (const surface of surfaces) {
    // Before the soul target is resolved or written: an existing install may still carry the
    // pre-#250 `Soul.md` name.
    if (surface === "hermes") migrateHermesSoulFile(hermesHomeDir(homeDir, options));
    for (const target of surfaceMemoryFiles(homeDir, repoRoot, surface, options)) {
      // skipPaths carries the reconcile engine's lane-suppressed repo-local targets;
      // a surface healed for its home-scoped file must not drag the repo file along.
      if (options.skipPaths?.includes(target.path)) continue;
      if (options.includeProjectTargets === false && isProjectMemoryTarget(target)) continue;
      const result = upsertSeraiBlock(target.path, memoryBodyForTarget(target.label, body), target.format);
      out.push({ surface, label: target.label, path: result.path, action: result.action });
    }
  }
  return out;
}

export interface MemoryBlockRemoveResult {
  surface: string;
  label: string;
  path: string;
  action: RemoveAction;
}

export function removeConnectMemoryBlocks(
  homeDir: string,
  repoRoot: string,
  surfaces: readonly string[],
  options: { includeProjectTargets?: boolean } & HermesPathOptions = {}
): MemoryBlockRemoveResult[] {
  const out: MemoryBlockRemoveResult[] = [];
  for (const surface of surfaces) {
    for (const target of surfaceMemoryFiles(homeDir, repoRoot, surface, options)) {
      if (options.includeProjectTargets === false && isProjectMemoryTarget(target)) continue;
      const result = removeSeraiBlock(target.path);
      out.push({ surface, label: target.label, path: result.path, action: result.action });
    }
    // Connect also owned the pre-#250 name. Where it survives as its own file beside
    // `SOUL.md` (case-sensitive filesystem), strip the block Serai wrote there too.
    const legacySoul = surface === "hermes" ? hermesLegacySoulPath(hermesHomeDir(homeDir, options)) : undefined;
    if (legacySoul) {
      const result = removeSeraiBlock(legacySoul);
      out.push({ surface, label: "hermes:soul-legacy", path: result.path, action: result.action });
    }
  }
  return out;
}
