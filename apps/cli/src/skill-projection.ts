import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import nativePath, { basename, dirname, join, resolve } from "node:path";

import type { OnboardSurface } from "./onboard.js";
import { hermesSkillDiscoveryRoots } from "./hermes-host-capabilities.js";

/**
 * Skill PROJECTIONS — one canonical body, several host-native directory symlinks.
 *
 * The W1.0 spike (`reports/autoskill-0912/W1-0-spike.md`) proved on this machine that
 * codex 0.153.3, claude-code 2.1.269 and hermes 0.21.0 all discover a symlinked
 * *directory* under their own skills root, list it exactly once, and round-trip the
 * `x-serai` provenance block byte-for-byte. That makes one canonical file under
 * `~/.agents/skills/<slug>` (or `<repo>/.agents/skills/<slug>`) serviceable to every
 * surface at once — instead of N real copies that fork the moment one host edits one.
 *
 * Three hard facts from the spike are encoded here as invariants, not as comments:
 *
 *  1. **Link the directory, never `SKILL.md`.** Codex drops a symlinked SKILL.md *file*
 *     (`loader/discovery_tests.rs:68-100`), so a file link is silently invisible on one
 *     of the three hosts. {@link managedSymlink} refuses it with a named reason.
 *  2. **Realpath decides management, `lstat` decides nothing.** Today's
 *     {@link import("./onboard.js").hasSymlinkWithinRoot} is an `lstat`-only walk that
 *     marks EVERY symlink `unmanaged` — under projections that would make Serai blind to
 *     the very links it planted. A link is managed iff its realpath lands inside a
 *     canonical root AND it is a directory link. Everything else stays untouched (A6).
 *  3. **One realpath = one write.** Three surfaces projecting one canonical file must
 *     produce one write, one backup, one stamp — not three (N14). {@link projectionWriteKey}
 *     is the dedupe key the reconcile apply loop keys on.
 *
 * This module is deliberately side-effect free: it classifies and resolves, it never
 * writes. Planting lives in `onboard.ts` (`planSkillProjection` + the `symlink` step),
 * write dedupe lives in `harness-reconcile.ts`.
 */

/**
 * Paths Serai must NEVER manage, even when a link inside them happens to resolve into
 * the canonical tree. A deliberate, unit-tested constant (N14): `~/.claude/skills/synced/`
 * is Claude Code's own 10-minute claude.ai writer and `~/.claude/plugins/**` is plugin-owned.
 * Neither existed on the probe host, so nothing but a test can keep this honest.
 * Relative to the home directory, POSIX separators.
 */
export const PROJECTION_EXCLUDED_HOME_PATHS: readonly string[] = [
  ".claude/skills/synced",
  ".claude/plugins"
] as const;

/** A directory carrying this marker is plugin-owned; never adopt or replace it. */
export const PROJECTION_PLUGIN_MARKER = ".claude-plugin";

export type ManagedSymlinkRejection =
  /** No symlink at this path (or nothing at all) — the ordinary managed-file rules apply. */
  | "not-a-symlink"
  /** A dangling or unreadable link: refuse rather than guess at its target. */
  | "unresolvable"
  /** The link points at a file. Codex drops symlinked SKILL.md files; link directories only. */
  | "file-link"
  /** Resolves outside every canonical root — a user-owned link, preserve it. */
  | "outside-canonical-tree"
  /** Inside `~/.claude/skills/synced/`, `~/.claude/plugins/**`, or a `.claude-plugin` package. */
  | "excluded-path"
  /** The slug is on the caller's never-manage list. */
  | "excluded-slug";

export type ManagedSymlinkVerdict =
  | { managed: true; realpath: string; canonicalRoot: string }
  | { managed: false; reason: ManagedSymlinkRejection; detail: string };

export interface ManagedSymlinkOptions {
  /** Home directory the excluded-path rules are anchored to. */
  homeDir?: string;
  /**
   * Slugs that stay unmanaged whatever their realpath says.
   *
   * NOT defaulted to `SERAI_MIRROR_EXCLUDED_SLUGS` (`sync-skills.ts`): that constant is
   * Serai's OWN shipped roster, i.e. exactly the slugs projections exist to serve, so
   * denying them here would disable the feature. Callers pass an operator override, or
   * the shipped roster when they deliberately want the shipped skills left alone.
   */
  excludedSlugs?: readonly string[];
}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Is `candidate` the directory `dir` or something below it?
 *
 * Under the Windows grammar `relative()` answers with an ABSOLUTE path when the two sit on
 * different drives or shares. A drive-letter answer (`D:\\elsewhere`) starts with neither `..`
 * nor a separator, so it is recognised through `isAbsolute`: a path on another drive is outside.
 * `pathApi` is a test seam for the path grammar; every production caller omits it.
 */
export function withinDir(
  candidate: string,
  dir: string,
  pathApi: Pick<typeof nativePath, "relative" | "isAbsolute" | "sep"> = nativePath
): boolean {
  if (candidate === dir) return true;
  const rel = pathApi.relative(dir, candidate);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(pathApi.sep) && !rel.startsWith("/") && !pathApi.isAbsolute(rel);
}

/**
 * Realpath-normalized canonical roots. macOS hands tests `/var/folders/...` paths whose
 * realpath is `/private/var/folders/...`; comparing unresolved roots against resolved
 * link targets would report every managed link as `outside-canonical-tree`.
 */
function normalizedRoots(canonicalRoots: readonly string[]): string[] {
  const out: string[] = [];
  for (const root of canonicalRoots) {
    const resolved = resolve(root);
    const real = safeRealpath(resolved) ?? resolved;
    if (!out.includes(real)) out.push(real);
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out;
}

/** True when `path` sits under a never-manage location (plugins, claude.ai's synced writer). */
export function isExcludedProjectionPath(path: string, homeDir?: string): boolean {
  const target = resolve(path);
  if (homeDir) {
    const home = resolve(homeDir);
    for (const rel of PROJECTION_EXCLUDED_HOME_PATHS) {
      if (withinDir(target, join(home, ...rel.split("/")))) return true;
    }
  }
  // A `.claude-plugin` marker anywhere between the path and the filesystem root means a
  // plugin package owns this tree. Bounded walk: plugin packages are shallow.
  let cursor = target;
  for (let depth = 0; depth < 12; depth++) {
    try {
      if (lstatSync(join(cursor, PROJECTION_PLUGIN_MARKER))) return true;
    } catch {
      // absent — keep walking
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return false;
}

/**
 * A6/N11: is this symlink one Serai planted (and may therefore write through), or a
 * user-owned link it must preserve untouched?
 *
 * Managed iff ALL of:
 *  - the path is a symlink,
 *  - it is not inside an excluded location and its slug is not excluded,
 *  - `realpathSync` resolves (no dangling links),
 *  - the resolved target is a DIRECTORY (codex drops file links),
 *  - the resolved target lands inside one of `canonicalRoots`.
 */
export function managedSymlink(
  path: string,
  canonicalRoots: readonly string[],
  options: ManagedSymlinkOptions = {}
): ManagedSymlinkVerdict {
  const target = resolve(path);
  let link;
  try {
    link = lstatSync(target);
  } catch {
    return { managed: false, reason: "not-a-symlink", detail: `${target} does not exist` };
  }
  if (!link.isSymbolicLink()) {
    return { managed: false, reason: "not-a-symlink", detail: `${target} is not a symlink` };
  }
  if (isExcludedProjectionPath(target, options.homeDir)) {
    return {
      managed: false,
      reason: "excluded-path",
      detail: `${target} is inside a never-managed location (claude.ai synced skills, a plugin package)`
    };
  }
  const real = safeRealpath(target);
  if (real === undefined) {
    return { managed: false, reason: "unresolvable", detail: `${target} does not resolve (dangling symlink)` };
  }
  // Both names: an ALIAS link (`~/.claude/skills/alias` → `~/.agents/skills/real-slug`)
  // would otherwise slip past a deny-list that names the resolved slug, and vice versa.
  if (options.excludedSlugs?.some((slug) => slug === basename(target) || slug === basename(real))) {
    return {
      managed: false,
      reason: "excluded-slug",
      detail: `${basename(target)} (resolving to ${basename(real)}) is on the never-manage slug list`
    };
  }
  let resolvedStat;
  try {
    resolvedStat = statSync(target);
  } catch {
    return { managed: false, reason: "unresolvable", detail: `${target} resolves to an unreadable target` };
  }
  if (!resolvedStat.isDirectory()) {
    return {
      managed: false,
      reason: "file-link",
      detail: `${target} links a file; hosts require a directory link (codex drops symlinked SKILL.md files)`
    };
  }
  const root = normalizedRoots(canonicalRoots).find((candidate) => withinDir(real, candidate));
  if (!root) {
    return {
      managed: false,
      reason: "outside-canonical-tree",
      detail: `${target} resolves to ${real}, outside every canonical skills root`
    };
  }
  return { managed: true, realpath: real, canonicalRoot: root };
}

/**
 * The canonical skills roots a projection may point into: the personal
 * `~/.agents/skills` root always, plus `<repo>/.agents/skills` when `repoRoot` is a
 * PRIMARY checkout.
 *
 * A git worktree is excluded on purpose: its `.agents/skills` is a throwaway lane tree,
 * and adopting it as canonical would let a lane's copy become the machine's shared body.
 * `.git` being a FILE is a worktree's gitdir pointer (the same discriminator
 * `shouldSuppressRepoDocWrites` uses, and the filesystem equivalent of
 * `git rev-parse --git-common-dir` !== `.git`) — no subprocess on a hot path.
 */
export function canonicalSkillRoots(homeDir: string, repoRoot?: string): string[] {
  const roots = [join(resolve(homeDir), ".agents", "skills")];
  if (repoRoot && isPrimaryCheckout(repoRoot)) {
    roots.push(join(resolve(repoRoot), ".agents", "skills"));
  }
  return roots;
}

/** True when `repoRoot` is a primary checkout (`.git` is a directory), not a worktree. */
export function isPrimaryCheckout(repoRoot: string): boolean {
  try {
    return lstatSync(join(resolve(repoRoot), ".git")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Where a surface's projection for `slug` lives.
 *
 * - claude-code: `~/.claude/skills/<slug>` → the canonical directory.
 * - hermes: `~/.serai/materialized/hermes/skills/<slug>` — the `skills.external_dirs`
 *   entry `~/.hermes/config.yaml` already names. Created on demand; the config is NEVER
 *   edited from here.
 * - codex: `undefined` — `~/.agents/skills` IS codex's user-scope root, so the canonical
 *   directory is already host-native and a projection would only add an alias.
 * - flowly / mcp: `undefined` (no projection contract).
 */
export function projectionPathForSurface(
  homeDir: string,
  surface: OnboardSurface,
  slug: string
): string | undefined {
  const home = resolve(homeDir);
  switch (surface) {
    case "claude-code":
      return join(home, ".claude", "skills", slug);
    case "hermes":
      return join(home, ".serai", "materialized", "hermes", "skills", slug);
    case "codex":
    case "flowly":
    case "mcp":
      return undefined;
  }
}

/** The repo-local projection path for claude-code, from a primary checkout only. */
export function repoProjectionPathForSurface(
  repoRoot: string,
  surface: OnboardSurface,
  slug: string
): string | undefined {
  if (surface !== "claude-code" || !isPrimaryCheckout(repoRoot)) return undefined;
  return join(resolve(repoRoot), ".claude", "skills", slug);
}

export interface ManagedWritePath {
  /** Safe to write through: either no symlink at all, or only managed projection links. */
  managed: boolean;
  /** A symlink component exists between `root` and `path`. */
  projected: boolean;
  /** Realpath-resolved write target. Equal to `resolve(path)` when nothing is symlinked. */
  canonicalPath: string;
  /** Why an unmanaged link was refused (absent when `managed`). */
  reason?: string;
}

/**
 * Resolve a managed write path: walk `root` → `path`, and for every symlink component
 * demand {@link managedSymlink}. One unmanaged link anywhere ⇒ the whole write is refused
 * with that link's reason, exactly as today's `hasSymlinkWithinRoot` refuses — the
 * difference is that a MANAGED projection now resolves to its canonical target instead of
 * being reported `unmanaged`.
 *
 * The returned `canonicalPath` is the realpath of the deepest existing ancestor with the
 * remaining (not-yet-created) segments re-appended, so a first write into a projected but
 * empty directory still lands on the canonical side.
 */
export function resolveManagedWritePath(
  path: string,
  root: string,
  canonicalRoots: readonly string[],
  options: ManagedSymlinkOptions = {},
  /** Test seam for the path grammar; every production caller omits it. */
  pathApi: Pick<typeof nativePath, "resolve" | "relative" | "isAbsolute" | "join" | "sep"> = nativePath
): ManagedWritePath {
  const boundary = pathApi.resolve(root);
  const target = pathApi.resolve(path);
  const rel = pathApi.relative(boundary, target);
  // Windows answers with an absolute path for a target on another drive or share; a drive-letter
  // answer starts with neither `..` nor a separator, so `isAbsolute` is what refuses it.
  if (rel.startsWith("..") || rel.startsWith("/") || rel.startsWith(pathApi.sep) || pathApi.isAbsolute(rel)) {
    return { managed: false, projected: false, canonicalPath: target, reason: `${target} escapes its install root ${boundary}` };
  }
  const segments = rel === "" ? [] : rel.split(pathApi.sep);
  let cursor = boundary;
  let projected = false;
  for (const segment of segments) {
    cursor = pathApi.join(cursor, segment);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch {
      break; // does not exist yet — nothing below it can be a link either
    }
    if (!stat.isSymbolicLink()) continue;
    const verdict = managedSymlink(cursor, canonicalRoots, options);
    if (!verdict.managed) {
      return { managed: false, projected: true, canonicalPath: target, reason: verdict.detail };
    }
    projected = true;
  }
  return { managed: true, projected, canonicalPath: projectionWriteKey(target) };
}

/**
 * N14 dedupe key: the realpath a write actually lands on. Three surfaces projecting one
 * canonical file all return the same key, so the apply loop writes/backs up/stamps once.
 * Resolves the deepest existing ancestor and re-appends the missing tail, so the key is
 * stable before the file exists.
 */
export function projectionWriteKey(path: string): string {
  const target = resolve(path);
  const tail: string[] = [];
  let cursor = target;
  for (let depth = 0; depth < 64; depth++) {
    const real = safeRealpath(cursor);
    if (real !== undefined) return tail.length === 0 ? real : join(real, ...tail);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
  return target;
}

/**
 * The MAP key for {@link projectionWriteKey}'s result on a case-insensitive filesystem.
 *
 * `realpathSync` preserves the case it was given, and APFS/HFS+ are case-INSENSITIVE by
 * default, so `~/.Agents/skills/x` and `~/.agents/skills/x` realpath to two different
 * strings naming one file — which would defeat the N14 dedupe and produce two writes, two
 * backups and two stamps of the same bytes. Case-fold the key on darwin and win32 only;
 * the write itself always uses the exact `projectionWriteKey` path, never this.
 */
export function projectionDedupeKey(path: string): string {
  const key = projectionWriteKey(path);
  return process.platform === "darwin" || process.platform === "win32" ? key.toLowerCase() : key;
}

// ---------------------------------------------------------------------------
// Per-host projection probe (S8 / N11).
//
// Invariant, per surface:
//     projectionResolves && realpathInsideCanonicalTree && hostCandidateCount == 1
//
// Fail any clause ⇒ that surface alone drops to generated do-not-edit copies. The two
// free checks (filesystem resolution, host candidate count by realpath) run every pass;
// the expensive host checks (`claude -p --output-format stream-json`, `codex exec`) cost
// a model turn and are NEVER run from here — the recorded host version is the gate, and a
// changed version marks the capability unknown until an explicit re-probe.
// ---------------------------------------------------------------------------

export type ProjectionMode = "symlink" | "copy";

export interface SurfaceProjectionProbe {
  surface: string;
  slug: string;
  /** The projection path resolves to a readable directory. */
  projectionResolves: boolean;
  /** That realpath lands inside a canonical root. */
  realpathInsideCanonicalTree: boolean;
  /** Distinct realpaths this host would collect for the slug. Ambiguity ⇒ > 1. */
  hostCandidateCount: number;
  /** Host version that produced this verdict, when the caller supplied one. */
  hostVersion?: string;
  probedAt: string;
  /**
   * The invariant `projectionResolves && realpathInsideCanonicalTree && candidateCount === 1`.
   */
  ok: boolean;
  /**
   * What this surface may be served by. `"copy"` means "a projection is NOT safe here —
   * materialize a real copy instead".
   *
   * W1 deliberately ships no automatic flip: DESIGN §12 **N11** settles OD1 with "no
   * generated-copy fallback needed in W1" (all three hosts probed `symlink-ok`) and keeps
   * only the probe, because two verdicts are version-bound and hermes' is state-bound.
   * Whoever wires the planting pass reads this field; nothing in-tree writes a copy today,
   * and `hub doctor` says so rather than claiming a fallback that did not happen.
   */
  mode: ProjectionMode;
  /** Human-readable failure cause (absent when `ok`). */
  reason?: string;
  /**
   * The recorded host version differs from the probed one, so the cached verdict is
   * stale: re-run the host-level check (claude-code's `stream-json init.skills[]`) before
   * trusting it. Never triggers a spawn from inside the probe.
   */
  hostVersionChanged?: boolean;
}

export interface ProbeProjectionInput {
  homeDir: string;
  surface: OnboardSurface;
  slug: string;
  canonicalRoots: readonly string[];
  /** ISO timestamp; tests pass a fixed clock. */
  now: string;
  /** `claude --version` / `codex --version` when the caller already has it. */
  hostVersion?: string;
  /** Version recorded by the last probe, for the version-change gate. */
  recordedHostVersion?: string;
  /** Override the candidate count (tests, or a host-native loader result). */
  hostCandidateCount?: number;
  excludedSlugs?: readonly string[];
  /**
   * The exact path to verify. A caller that ENUMERATED a projection must pass the path it
   * found: `projectionPathForSurface` is only one of a surface's projection paths (hermes
   * has two — its own skills root and the materialized `external_dirs` root), so probing
   * the default while having discovered the other reports a healthy link as broken.
   */
  projectionPath?: string;
  /**
   * Host discovery roots, when the caller already computed them. Hermes' roots come from
   * reading `~/.hermes/config.yaml`; a doctor pass over N slugs must not re-read it N times.
   */
  hostRoots?: readonly string[];
}

/**
 * Distinct realpaths a host would discover for `slug` across its own roots. This is a
 * faithful filesystem replica of the dedupe every host performs: codex canonicalizes the
 * SKILL.md path before merging roots (`loader/host_merge.rs:232`), hermes keys candidates
 * on `Path.resolve()` (`tools/skills_tool.py:319-357`) and REFUSES when the count is > 1.
 */
export function hostSkillCandidateRealpaths(roots: readonly string[], slug: string): string[] {
  const seen: string[] = [];
  for (const root of roots) {
    const entry = join(resolve(root), slug, "SKILL.md");
    const real = safeRealpath(entry);
    if (real === undefined) continue;
    if (!seen.includes(real)) seen.push(real);
  }
  return seen;
}

/** The roots a host scans for `slug`, in the host's own order. */
export function hostSkillRoots(homeDir: string, surface: OnboardSurface, options: { hermesHome?: string } = {}): string[] {
  const home = resolve(homeDir);
  switch (surface) {
    case "claude-code":
      return [join(home, ".claude", "skills")];
    case "codex":
      return [join(home, ".agents", "skills"), join(home, ".codex", "skills")];
    case "hermes":
      return hermesSkillDiscoveryRoots(home, options);
    case "flowly":
    case "mcp":
      return [];
  }
}

export function probeSkillProjection(input: ProbeProjectionInput): SurfaceProjectionProbe {
  // Verify the path the caller actually found, when it supplied one. Codex has no
  // projection at all: its host root IS the canonical root, so the canonical directory
  // itself is what must resolve.
  const probePath = input.projectionPath
    ?? projectionPathForSurface(input.homeDir, input.surface, input.slug)
    ?? join(resolve(input.homeDir), ".agents", "skills", input.slug);
  const real = safeRealpath(probePath);
  let projectionResolves = false;
  try {
    projectionResolves = real !== undefined && statSync(probePath).isDirectory();
  } catch {
    projectionResolves = false;
  }
  const realpathInsideCanonicalTree = real !== undefined
    && normalizedRoots(input.canonicalRoots).some((root) => withinDir(real, root));
  const hostCandidateCount = input.hostCandidateCount
    ?? hostSkillCandidateRealpaths(input.hostRoots ?? hostSkillRoots(input.homeDir, input.surface), input.slug).length;
  const hostVersionChanged = input.hostVersion !== undefined
    && input.recordedHostVersion !== undefined
    && input.hostVersion !== input.recordedHostVersion;
  const failures: string[] = [];
  if (!projectionResolves) failures.push(`${probePath} does not resolve to a readable directory`);
  if (!realpathInsideCanonicalTree) failures.push(`${probePath} resolves outside the canonical skills tree`);
  if (hostCandidateCount !== 1) {
    failures.push(hostCandidateCount === 0
      ? `${input.surface} discovers no copy of ${input.slug}`
      : `${input.surface} discovers ${hostCandidateCount} distinct copies of ${input.slug} (hermes refuses an ambiguous slug outright)`);
  }
  if (hostVersionChanged) {
    failures.push(`${input.surface} version changed ${input.recordedHostVersion} → ${input.hostVersion}; capability unknown until re-probed`);
  }
  const ok = failures.length === 0;
  return {
    surface: input.surface,
    slug: input.slug,
    projectionResolves,
    realpathInsideCanonicalTree,
    hostCandidateCount,
    ...(input.hostVersion !== undefined ? { hostVersion: input.hostVersion } : {}),
    probedAt: input.now,
    ok,
    mode: ok ? "symlink" : "copy",
    ...(ok ? {} : { reason: failures.join("; ") }),
    ...(hostVersionChanged ? { hostVersionChanged } : {})
  };
}

/**
 * Enumerate the managed projections directly under one surface's skills root.
 *
 * Shared by `hub doctor` and the reconcile pass so both describe the same thing, and so
 * hermes' `config.yaml` is read once per pass instead of once per slug (the doctor check
 * used to re-read it for every projected slug).
 *
 * `broken` is deliberately narrow: a dangling link counts only when its **lexical** target
 * points into a canonical root, i.e. one Serai plausibly planted. A foreign broken link
 * under `~/.claude/skills` is none of Serai's business — `hub update` cannot clear it and
 * reconcile produces no diff for a slug it does not ship, so reporting it as a fault the
 * operator must fix would be an unclearable nag.
 */
export function listProjectedSlugs(
  skillsRoot: string,
  canonicalRoots: readonly string[],
  options: ManagedSymlinkOptions = {}
): { projected: { slug: string; path: string; realpath: string }[]; broken: { slug: string; path: string; detail: string }[]; foreign: string[] } {
  const projected: { slug: string; path: string; realpath: string }[] = [];
  const broken: { slug: string; path: string; detail: string }[] = [];
  const foreign: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(resolve(skillsRoot));
  } catch {
    return { projected, broken, foreign };
  }
  const roots = normalizedRoots(canonicalRoots);
  for (const slug of entries.sort()) {
    const path = join(resolve(skillsRoot), slug);
    try {
      if (!lstatSync(path).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const verdict = managedSymlink(path, canonicalRoots, options);
    if (verdict.managed) {
      projected.push({ slug, path, realpath: verdict.realpath });
      continue;
    }
    if (verdict.reason === "unresolvable" && lexicalTargetInsideRoots(path, roots)) {
      broken.push({ slug, path, detail: verdict.detail });
      continue;
    }
    foreign.push(slug);
  }
  return { projected, broken, foreign };
}

/** Does the link's TEXTUAL target land inside a canonical root (without resolving it)? */
function lexicalTargetInsideRoots(path: string, roots: readonly string[]): boolean {
  let target: string;
  try {
    target = readlinkSync(path);
  } catch {
    return false;
  }
  const absolute = resolve(dirname(path), target);
  return roots.some((root) => withinDir(absolute, root));
}
