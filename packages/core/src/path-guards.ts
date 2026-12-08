const secretPathPatterns: RegExp[] = [
  /(^|\/)\.env(\.[^/]*)?$/i,
  /(^|\/)\.envrc$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)\.pypirc$/i,
  /(^|\/)\.mcp\.json$/i,
  // Legacy/per-surface durable credentials, including backups and staging files.
  // Scope to .serai: ordinary application files named agent.json are not secrets.
  /(^|\/)\.serai\/agent(?:\.[^/]+)?\.json(?:\.[^/]*)?$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.[^/]*)?$/i,
  /\.(pem|p12|pfx|keystore)$/i,
  /(^|\/)\.ssh\//i,
  /(^|\/)\.aws\/credentials$/i,
  /(^|\/)(service-account|serviceaccount)[^/]*\.json$/i,
  /(^|\/)[^/]*credentials[^/]*\.json$/i,
  /(^|\/)secrets?\.(json|ya?ml|toml|env)$/i
];

const secretPathAllow: RegExp[] = [/(^|\/)\.env\.(example|sample|template|dist)$/i];

const memoryFilePattern = /(^|\/)MEMORY\.md$/i;

/**
 * Native host-agent recall is an operator-private channel, not hub-governed memory.
 * Keep the exemption intentionally narrower than HOST_MEMORY_ANCHOR_DIRS: `.serai`
 * remains governed because it is hub-owned state, while the host's Claude, Codex,
 * and Hermes memory indexes plus their sibling files stay writable by that host.
 */
const memoryPathAllow: RegExp[] = [
  /^\/(?:(?:Users|home)\/[^/]+|root|[A-Za-z]:\/Users\/[^/]+)\/\.(claude|codex|hermes)\/memor(?:y|ies)\/.+$/i,
  /^\/(?:(?:Users|home)\/[^/]+|root|[A-Za-z]:\/Users\/[^/]+)\/\.(claude|codex|hermes)\/(projects|agents|workspaces)\/[^/]+\/(?:state\/)?memor(?:y|ies)\/.+$/i
];

function normalizedPathWithTraversal(filePath: string): string {
  return `/${resolveTraversal(pathSegments(filePath.replace(/\\/g, "/"))).join("/")}`;
}

/** True when the literal spelling asks for the native-memory exemption before traversal is applied. */
export function looksLikeNativeMemoryPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return memoryPathAllow.some((rx) => rx.test(normalized));
}

/** True only when the lexically resolved path remains inside a native host-memory root. */
export function isNativeMemoryPath(filePath: string): boolean {
  const resolved = normalizedPathWithTraversal(filePath);
  return memoryPathAllow.some((rx) => rx.test(resolved));
}

/** Host-agent home directories that can contain a governed memory root. */
const HOST_MEMORY_ANCHOR_DIRS = new Set([".claude", ".serai", ".codex", ".hermes"]);

const memorySegmentPattern = /^memor(?:y|ies)$/i;

/**
 * The segments the real host layouts put BETWEEN an anchor dir and its memory dir.
 * `<*>` is exactly one arbitrary segment (a project slug, agent id, workspace id).
 *
 * An unbounded `(?:[^/]+\/)*` wildcard used to stand in for this, which made ANY `memory/`
 * directory under an anchor a host memory root — including tracked source inside a fleet
 * worktree, e.g. `.serai/cache/fleets/<id>/worktrees/<wt>/apps/web/app/app/memory/page.tsx`.
 * Enumerating the layouts (plus a shallow generic allowance for near-variants) keeps the
 * guard on host state and off the workspace tree.
 */
const HOST_MEMORY_LAYOUTS: readonly (readonly string[])[] = [
  [],                             // .claude/memory/ , .serai/memories/
  ["projects", "<*>"],            // .claude/projects/<slug>/memory/ , .codex/projects/<slug>/memory/
  ["agents", "<*>"],              // .serai/agents/<id>/memories/
  ["cache", "agents", "<*>"],     // .serai/cache/agents/<id>/memories/
  ["workspaces", "<*>"],          // .hermes/workspaces/<id>/memories/
  ["workspaces", "<*>", "state"]  // .hermes/workspaces/<id>/state/memories/
];

/**
 * How deep a NON-enumerated layout may still count. Two segments covers close variants of
 * the shapes above without reaching into a checked-out source tree, which is always many
 * segments below the anchor.
 */
const MAX_GENERIC_HOST_MEMORY_DEPTH = 2;

function isHostMemoryInterior(segments: string[]): boolean {
  if (segments.length <= MAX_GENERIC_HOST_MEMORY_DEPTH) return true;
  return HOST_MEMORY_LAYOUTS.some((layout) =>
    layout.length === segments.length &&
    layout.every((piece, index) => piece === "<*>" || piece === segments[index]!.toLowerCase()));
}

function pathSegments(filePath: string): string[] {
  return filePath.replace(/\\/g, "/").split("/").filter(Boolean);
}

/**
 * Collapse `.` and `..` before matching. Without it, `.claude/projects/x/../../../apps/web`
 * reads as if it were still under the anchor, and the reverse (`apps/../.claude/memory/x`)
 * escapes the guard entirely.
 */
function resolveTraversal(segments: string[]): string[] {
  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === ".") continue;
    if (segment === "..") {
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  return resolved;
}

function hasFollowingSegment(segments: string[], index: number): boolean {
  return index >= 0 && index < segments.length - 1;
}

export function matchesSecretPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  // Check both spellings: traversal must not hide a credential path, but lexical
  // normalization must not relax a previously guarded path (e.g. .ssh/../file).
  const matches = (candidate: string) =>
    !secretPathAllow.some((rx) => rx.test(candidate)) && secretPathPatterns.some((rx) => rx.test(candidate));
  if (matches(normalized)) return true;
  const traversed = normalizedPathWithTraversal(normalized);
  return traversed !== normalized && matches(traversed);
}

export function matchesMemoryPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const segments = resolveTraversal(pathSegments(normalized));
  const resolved = `/${segments.join("/")}`;
  if (isNativeMemoryPath(resolved)) return false;
  if (memoryFilePattern.test(resolved)) return true;
  for (let anchorIndex = 0; anchorIndex < segments.length; anchorIndex += 1) {
    if (!HOST_MEMORY_ANCHOR_DIRS.has(segments[anchorIndex]!.toLowerCase())) continue;
    // `segments.length - 1` because a memory ROOT always has something under it; the
    // anchor's own `memory` file (not directory) is not what this guard governs.
    for (let index = anchorIndex + 1; index < segments.length - 1; index += 1) {
      if (!memorySegmentPattern.test(segments[index]!)) continue;
      if (isHostMemoryInterior(segments.slice(anchorIndex + 1, index))) return true;
    }
  }
  return false;
}

export function matchesSkillPath(filePath: string): boolean {
  const segments = pathSegments(filePath).map((segment) => segment.toLowerCase());
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if ((segment === ".claude" || segment === ".agents" || segment === ".hermes") && segments[index + 1] === "skills") {
      return hasFollowingSegment(segments, index + 1);
    }
    if (segment === ".codex" || segment === ".openclaw") {
      const skillsIndex = segments.indexOf("skills", index + 1);
      if (hasFollowingSegment(segments, skillsIndex)) return true;
    }
  }
  return false;
}

/**
 * Host directories that hold an agent harness's own wiring. A `hooks.json` here is the
 * surface's hook registration (`hub connect` writes `~/.codex/hooks.json`).
 */
const HARNESS_SURFACE_DIRS = new Set([".claude", ".codex", ".cursor", ".hermes", ".flowly", ".openclaw"]);

/**
 * First segment under a surface dir that is NOT harness wiring: skills belong to the skill
 * guard, memory to the memory guard, and a checked-out worktree is ordinary source.
 */
const HARNESS_CONFIG_FOREIGN_INTERIOR = new Set(["skills", "memory", "memories", "worktrees"]);

/** Same shallow allowance the memory guard uses: near-variants of a layout, never a source tree. */
const MAX_HARNESS_HOOKS_INTERIOR_DEPTH = 2;

const claudeSettingsFilePattern = /^settings(?:\.[^/]+)?\.json$/;

/**
 * The file a harness directory is guarded FOR, by directory name. `harnessConfigSegmentsClass`
 * and `isHarnessConfigDirectory` both read this table, so "which file under which directory"
 * is stated once.
 */
const HARNESS_CONFIG_DIRECTORY_FILES: Readonly<Record<string, { file: string; matches: (file: string) => boolean; pathClass: HarnessConfigPathClass }>> = {
  // `.claude/settings.json` and `.claude/settings.<layer>.json` (project, local and home layers).
  ".claude": { file: "settings.json", matches: (file) => claudeSettingsFilePattern.test(file), pathClass: "claude-settings" },
  // Codex reads hook enablement, hook trust state and MCP wiring from this file.
  ".codex": { file: "config.toml", matches: (file) => file === "config.toml", pathClass: "codex-config" },
  // The repo binding: it decides whether Serai governs this checkout at all.
  ".serai": { file: "config.json", matches: (file) => file === "config.json", pathClass: "serai-binding" },
  // Hermes reads its plugin enablement, skill roots and MCP wiring from this file.
  ".hermes": { file: "config.yaml", matches: (file) => file === "config.yaml", pathClass: "hermes-config" },
  // Flowly's native MCP server map lives in this file.
  ".flowly": { file: "config.json", matches: (file) => file === "config.json", pathClass: "flowly-config" }
};

/**
 * Harness config that is a FILE beside the surface directory, not inside one: Claude Code keeps
 * its user-level MCP server map in `~/.claude.json`. Matched by file name alone, like the
 * directory table matches by directory name alone; a home relocated under another name (a custom
 * `HERMES_HOME` / `FLOWLY_HOME`, a profile directory) is deliberately not matched by either table.
 */
const HARNESS_CONFIG_STANDALONE_FILES: Readonly<Record<string, HarnessConfigPathClass>> = {
  ".claude.json": "claude-user-config"
};

const HARNESS_HOOKS_FILE = "hooks.json";

/** Which family of harness config a path belongs to. Safe to print: it names a class, never a path. */
export type HarnessConfigPathClass =
  | "claude-settings"
  | "claude-user-config"
  | "codex-config"
  | "hermes-config"
  | "flowly-config"
  | "serai-binding"
  | "surface-hooks";

function harnessConfigSegmentsClass(segments: string[]): HarnessConfigPathClass | undefined {
  const name = segments[segments.length - 1];
  if (name !== undefined && Object.hasOwn(HARNESS_CONFIG_STANDALONE_FILES, name)) return HARNESS_CONFIG_STANDALONE_FILES[name];
  if (segments.length < 2) return undefined;
  const file = segments[segments.length - 1]!;
  const parent = segments[segments.length - 2]!;
  const directory = Object.hasOwn(HARNESS_CONFIG_DIRECTORY_FILES, parent) ? HARNESS_CONFIG_DIRECTORY_FILES[parent] : undefined;
  if (directory?.matches(file)) return directory.pathClass;
  return harnessHooksSegmentsMatch(segments) ? "surface-hooks" : undefined;
}

function harnessHooksSegmentsMatch(segments: string[]): boolean {
  const file = segments[segments.length - 1]!;
  if (file !== HARNESS_HOOKS_FILE) return false;
  for (let anchorIndex = segments.length - 2; anchorIndex >= 0; anchorIndex -= 1) {
    if (!HARNESS_SURFACE_DIRS.has(segments[anchorIndex]!)) continue;
    const interior = segments.slice(anchorIndex + 1, segments.length - 1);
    if (interior.length > MAX_HARNESS_HOOKS_INTERIOR_DEPTH) continue;
    // An unresolved `.`/`..` inside the window is the OTHER spelling's job (see below).
    if (interior.some((segment) => segment === "." || segment === "..")) continue;
    if (interior.length > 0 && HARNESS_CONFIG_FOREIGN_INTERIOR.has(interior[0]!)) continue;
    return true;
  }
  return false;
}

/**
 * True for a harness hook / hub wiring config file (HUBREV-P7, decision HUBREV-D5(b)):
 * `.claude/settings.json`, `.claude/settings.*.json`, `.claude.json`, `.codex/config.toml`,
 * `.hermes/config.yaml`, `.flowly/config.json`, a surface `hooks.json`, and `.serai/config.json`
 * — in the home form and the repository form alike.
 *
 * Segment-based and case-insensitive (the default macOS and Windows filesystems are), and it
 * checks both the literal and the traversal-resolved spelling so `a/../.claude/settings.json`
 * and `.claude/x/../settings.json` cannot hide the target. Symlink identity is not decided
 * here: callers pass every alias the host resolved.
 */
export function matchesHarnessConfigPath(filePath: string): boolean {
  return harnessConfigPathClass(filePath) !== undefined;
}

/** The class of harness config `filePath` names, by the same rule as `matchesHarnessConfigPath`. */
export function harnessConfigPathClass(filePath: string): HarnessConfigPathClass | undefined {
  const literal = pathSegments(filePath).map((segment) => segment.toLowerCase());
  return harnessConfigSegmentsClass(literal) ?? harnessConfigSegmentsClass(resolveTraversal(literal));
}

/**
 * True for a DIRECTORY that directly holds a harness config file: `.claude`, `.codex`, `.serai`
 * and the other surface directories (`<surface>/hooks.json`), in any spelling the file predicate
 * accepts. Removing or renaming such a directory removes the wiring file inside it, so `rm -rf`
 * and `mv` treat it like the file. It asks `harnessConfigSegmentsClass` about the directory's own
 * name plus the file that directory is guarded for; there is no second list of directories.
 *
 * Deliberately shallow: a directory ABOVE a surface directory (`~`, the repo root) and an interior
 * directory below one (`.hermes/plugins/<plugin>`) are not reported.
 */
export function isHarnessConfigDirectory(directoryPath: string): boolean {
  const literal = pathSegments(directoryPath).map((segment) => segment.toLowerCase());
  return [literal, resolveTraversal(literal)].some((segments) => {
    const name = segments[segments.length - 1];
    if (name === undefined || name === "." || name === "..") return false;
    const files = [
      ...(Object.hasOwn(HARNESS_CONFIG_DIRECTORY_FILES, name) ? [HARNESS_CONFIG_DIRECTORY_FILES[name]!.file] : []),
      HARNESS_HOOKS_FILE
    ];
    return files.some((file) => harnessConfigSegmentsClass([name, file]) !== undefined);
  });
}

const HARNESS_CONFIG_CLASS_LABELS: Record<HarnessConfigPathClass, string> = {
  "claude-settings": "Claude settings",
  "claude-user-config": "Claude user config",
  "codex-config": "Codex config",
  "hermes-config": "Hermes config",
  "flowly-config": "Flowly config",
  "serai-binding": "Serai repo binding",
  "surface-hooks": "surface hooks.json"
};

/** The slice of a hook event record the closeout line reads. */
export interface HarnessConfigWriteNoticeEvent {
  id?: string;
  workspaceId?: string;
  sessionId?: string;
  decision?: string;
  metadata?: Record<string, unknown>;
}

/**
 * The one plain closeout line for a session whose hook records carry `harnessConfigWrite`
 * (HUBREV-P7, decision HUBREV-D5(b): record-only is never silent). It prints counts and path
 * CLASSES only: no path, no command, no content. `undefined` when the session recorded none.
 */
export function renderHarnessConfigWriteNotice(
  events: readonly HarnessConfigWriteNoticeEvent[],
  scope: { workspaceId: string; sessionId: string }
): string | undefined {
  const seen = new Set<string>();
  const classes = new Set<string>();
  let allowed = 0;
  let stopped = 0;
  for (const event of events) {
    if (event.sessionId !== scope.sessionId || event.workspaceId !== scope.workspaceId) continue;
    if (event.metadata?.harnessConfigWrite !== true) continue;
    if (event.id !== undefined) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
    }
    if (event.decision === "allow") allowed += 1;
    else stopped += 1;
    // The record's own class comes first: a redacted path spelling may no longer name one.
    const stamped = event.metadata.harnessConfigPathClass;
    if (typeof stamped === "string" && Object.hasOwn(HARNESS_CONFIG_CLASS_LABELS, stamped)) {
      classes.add(HARNESS_CONFIG_CLASS_LABELS[stamped as HarnessConfigPathClass]);
      continue;
    }
    for (const key of ["harnessConfigResolvedPath", "harnessConfigPath"] as const) {
      const value = event.metadata[key];
      const pathClass = typeof value === "string" ? harnessConfigPathClass(value) : undefined;
      if (!pathClass) continue;
      classes.add(HARNESS_CONFIG_CLASS_LABELS[pathClass]);
      break;
    }
  }
  if (allowed + stopped === 0) return undefined;
  const counts = [
    ...(allowed > 0 ? [`${allowed} allowed and recorded`] : []),
    ...(stopped > 0 ? [`${stopped} stopped`] : [])
  ].join(", ");
  const named = classes.size > 0 ? [...classes].sort().join(", ") : "harness config";
  return `Harness config write this session: ${counts} (${named}). ` +
    `An agent tool call targeted hook or hub wiring config; check the wiring with \`hub doctor\`.`;
}

const sshUrlSchemes = new Set(["ssh", "git+ssh", "ssh+git"]);

/** A hash-less grant cannot authorize these tools; the whole input must be bound. */
export function isInputBoundApprovalTool(toolName: string): boolean {
  return toolName === "git.push";
}

/** Credential-free URL normalization shared by the executor and browser approval display. */
export function canonicalGitPushUrl(url: string): string {
  const helper = /^([A-Za-z0-9][A-Za-z0-9+.-]*)::(.*)$/su.exec(url);
  if (helper) return `${helper[1]}::${canonicalGitPushUrl(helper[2] ?? "")}`;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/su.exec(url);
  if (!scheme) return url;
  const protocol = scheme[1] ?? "";
  const rest = scheme[2] ?? "";
  const authorityEnd = rest.search(/[/?#]/u);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const at = authority.lastIndexOf("@");
  if (at === -1) return url;
  const login = sshUrlSchemes.has(protocol.toLowerCase()) ? authority.slice(0, at).split(":")[0] : "";
  return `${protocol}://${login ? `${login}@` : ""}${rest.slice(at + 1)}`;
}
