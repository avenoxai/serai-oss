import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, rmdirSync, statSync, symlinkSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import nativePath, { dirname, join, posix, resolve } from "node:path";
import {
  CONNECT_VERIFICATION_TASK,
  DEFAULT_SKILL_LAYOUT,
  nestedSubSkills,
  OPERATOR_POLICY_SKILLS,
  skillInstallRelativeDir,
  skillsInstalledForLayout,
  type SkillLayout
} from "@serai/core";
import { CLAUDE_CODE_POSTTOOL_MATCHER, CLAUDE_CODE_PRETOOL_MATCHER } from "./connect-config.js";
import {
  codexUserSkillRoot,
  flowlyHomeDir,
  hermesHomeDir,
  readSkillLayout,
  SKILL_NAME,
  skillInstallDir,
  skillLayoutStatePath,
  skillsRootForSurface
} from "./skill-roots.js";
import type { FlowlyPathOptions } from "./skill-roots.js";

import { canonicalSkillFileContent, sameInstalledSkillFile, stampInstalledSkill } from "./skill-install-provenance.js";
import {
  managedSymlink,
  projectionPathForSurface,
  projectionWriteKey,
  repoProjectionPathForSurface,
  resolveManagedWritePath
} from "./skill-projection.js";

// The per-surface skill roots and the layout reader moved to the dependency-light
// `skill-roots.ts` so the per-prompt installed-skill probe never loads this module; they stay
// part of this module's public surface.
export {
  codexUserSkillRoot,
  flowlyHomeDir,
  readSkillLayout,
  SKILL_NAME,
  skillInstallDir,
  skillLayoutStatePath,
  skillsRootForSurface
};

export const onboardSurfaces = ["claude-code", "codex", "hermes", "flowly", "mcp"] as const;
export type OnboardSurface = (typeof onboardSurfaces)[number];
export const plannedOnboardSurfaces = ["cursor", "chatgpt-desktop", "claude-desktop", "openclaw", "claude-managed-agent"] as const;

export function assertOnboardSurface(value: string): OnboardSurface {
  if ((onboardSurfaces as readonly string[]).includes(value)) {
    return value as OnboardSurface;
  }
  if ((plannedOnboardSurfaces as readonly string[]).includes(value)) {
    throw new Error(
      `Onboard surface "${value}" is planned but not installable yet. ` +
        `Supported now: ${onboardSurfaces.join(", ")}.`
    );
  }
  throw new Error(
    `Unsupported onboard surface "${value}". Supported: ${onboardSurfaces.join(", ")}. ` +
      `Planned surfaces: ${plannedOnboardSurfaces.join(", ")}.`
  );
}

/**
 * Presence probe for {@link detectOnboardSurfaces}, which must never throw: a corrupt
 * `active_profile` is a Flowly-local problem, and letting it escape from detection would
 * take auto-detection down for every OTHER surface in the same call. Answer from the
 * resolved profile when it resolves and from the default `~/.flowly` root when it does
 * not — {@link flowlyHomeDir} still refuses the bad profile on every write path.
 */
function flowlyInstallPresent(homeDir: string, options: FlowlyPathOptions = {}): boolean {
  try {
    if (existsSync(options.flowlyHome ?? flowlyHomeDir(homeDir))) return true;
  } catch {
    // Unresolvable profile — fall back to the default root probe below.
  }
  return existsSync(join(homeDir, ".flowly"));
}

export interface OnboardOptions extends FlowlyPathOptions {
  surface: OnboardSurface;
  homeDir: string;
  repoRoot: string;
  force?: boolean;
  /**
   * Install layout. Omitted → the persisted machine layout ({@link readSkillLayout}), which
   * defaults to `flat` — today's behaviour — so an existing install never changes shape
   * because a caller forgot to thread the option.
   */
  skillLayout?: SkillLayout;
}

export type OnboardStepAction = "write" | "skip-unchanged" | "skip-exists" | "remove" | "symlink";

export interface OnboardFileStep {
  action: OnboardStepAction;
  path: string;
  content: string;
  reason: string;
  /** A removal may only retire unchanged bytes whose replacement is present. */
  expectedWriteContent?: string | null;
  symlinkRoot?: string;
  /**
   * Realpath the write actually lands on. Differs from `path` only when the step
   * traverses a MANAGED projection link, in which case `path` stays the surface-visible
   * location (what the operator sees) and this is the one canonical file touched (N14).
   */
  canonicalPath?: string;
  /** `symlink` steps only: the directory the link points at. */
  target?: string;
  /**
   * `symlink` steps only: what planning observed at `path` — the link's target, or
   * `null` for "nothing there". Re-checked at apply time, exactly like
   * `expectedWriteContent` guards a write.
   */
  expectedLinkTarget?: string | null;
  /**
   * Steps that must land together or not at all.
   *
   * `applyOnboardPlan` catches per-step errors and carries on — correct for independent
   * files, WRONG for a projection unit: a failure on `~/.hermes/skills/<slug>` used to let
   * the materialized link land anyway, leaving a real dir plus a projection for one slug =
   * spike CASE B, the ambiguity N11 forbids. Once any step carrying a group id fails, the
   * rest of that group is refused.
   */
  group?: string;
  /**
   * Canonical roots the step was planned against, when a projection context was in force.
   * Lets `applyOnboardPlan` re-run the SAME managed-symlink predicate at apply time instead
   * of falling back to the strict `lstat` walk and refusing a link Serai planted.
   */
  projectionRoots?: readonly string[];
  /**
   * `symlink` steps only: a REAL directory the link replaces, already adopted through
   * the reconciler. Backed up whole before removal, so the slug is never left half
   * converted (N11/N12: a real dir and a projection for the same slug must never coexist).
   */
  replacesRealDir?: { path: string; backupDir: string };
  router?: { path: string; content: string };
  legacyPackage?: { path: string; snapshot: Record<string, string>; replacements: { path: string; content: string; relPath: string }[] };
  removalGuard?: {
    expectedContentHash: string;
    replacementPath: string;
    replacementContentHash: string;
    replacementRelPath: string;
  };
}

export interface OnboardSnippet {
  label: string;
  language: "json" | "toml" | "text";
  content: string;
}

export interface OnboardPlan {
  surface: OnboardSurface;
  homeDir: string;
  steps: OnboardFileStep[];
  snippets: OnboardSnippet[];
  nextSteps: string[];
  bugWatch: string[];
}

export interface OnboardApplyResult {
  surface: OnboardSurface;
  written: string[];
  skipped: string[];
  /** Superseded layout copies safely deleted after their replacements are present. */
  removed: string[];
  errors: { path: string; message: string }[];
}

export type ConnectSourceKind = "agent-doc" | "managed-memory";

export interface ConnectContextSource {
  kind: ConnectSourceKind;
  name: string;
  rootUri: string;
  path: string;
  type: "markdown-folder";
  alias: string;
  includeGlobs: string[];
  excludeGlobs: string[];
  indexStrategy: "watch" | "manual";
  status: "detected" | "missing";
}

export interface ConnectPlan {
  surfaces: OnboardSurface[];
  detectedSurfaces: OnboardSurface[];
  /** Layout this plan installs under, and where the domain sub-skills land inside it. */
  skillLayout: SkillLayout;
  subSkillInstallPath: string;
  surfacePlans: ReturnType<typeof summarizeOnboardPlan>[];
  contextSources: ConnectContextSource[];
  verificationCommands: string[];
  nextSteps: string[];
  bugWatch: string[];
  warnings: string[];
}

const SKILL_DIR_REL = ".agents/skills/serai-agent-bootstrap";
const SKILLS_ROOT_REL = ".agents/skills";

// SKR-9 / P1.5 — skill layout selection. The state path and the fail-soft reader live in
// `skill-roots.ts` (the installed-skill probe reads them on every prompt); the writer stays here.
/** Persist the operator's layout choice. Returns the path written. */
export function writeSkillLayout(homeDir: string, layout: SkillLayout): string {
  const path = skillLayoutStatePath(homeDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ layout }, null, 2)}\n`, "utf8");
  return path;
}

/** The layout an option bag asked for, else the persisted machine layout. */
export function resolveSkillLayout(homeDir: string, requested?: SkillLayout): SkillLayout {
  return requested ?? readSkillLayout(homeDir);
}

/**
 * Absolute install directory for ONE skill slug on a surface under `layout`.
 * Undefined for surfaces with no on-disk skill install (mcp).
 */
export function skillPackageInstallDir(
  homeDir: string,
  surface: OnboardSurface,
  slug: string,
  layout: SkillLayout = readSkillLayout(homeDir),
  options: FlowlyPathOptions = {}
): string | undefined {
  const root = skillsRootForSurface(homeDir, surface, options);
  if (!root) return undefined;
  return join(root, ...skillInstallRelativeDir(slug, (nestedSubSkills() as readonly string[]).includes(slug) ? layout : "flat").split("/"));
}

export function defaultRepoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "..");
}

export function loadSkillFiles(repoRoot: string): { relPath: string; content: string }[] {
  const skillRoot = resolve(repoRoot, SKILL_DIR_REL);
  let stat;
  try {
    stat = statSync(skillRoot);
  } catch (error) {
    throw new Error(
      `Skill source not found at ${skillRoot}. ` +
        `Run from a Serai checkout, or pass --repoRoot to override. ` +
        `(${(error as Error).message})`
    );
  }
  if (!stat.isDirectory()) {
    throw new Error(`Skill source path is not a directory: ${skillRoot}`);
  }
  const collected: { relPath: string; content: string }[] = [];
  walk(skillRoot, skillRoot, collected);
  if (collected.length === 0) {
    throw new Error(`No skill files found under ${skillRoot}.`);
  }
  return collected.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/**
 * Every skill package the installer copies (router + sub/closeout skills), each
 * with its full file set. Single source of truth shared with `harness-manifest`
 * so the drift detector hashes exactly the files `hub connect` installs — they
 * can never enumerate a different set.
 */
export interface SkillPackage {
  slug: string;
  /** Install directory relative to the surface's skills root, POSIX-separated. */
  installDir: string;
  files: { relPath: string; content: string }[];
}

export function loadAllSkillPackages(
  repoRoot: string,
  layout: SkillLayout = DEFAULT_SKILL_LAYOUT
): SkillPackage[] {
  // Operator-policy skills ride along under the nested layout when the checkout carries them.
  // The public export ships without them, so an absent one is skipped; every product skill
  // (router, sub-skills, closeout) still throws when its source is missing.
  const skillsRoot = resolve(repoRoot, SKILLS_ROOT_REL);
  const slugs = skillsInstalledForLayout(layout).filter(
    (slug) => !(OPERATOR_POLICY_SKILLS as readonly string[]).includes(slug) || existsSync(join(skillsRoot, slug))
  );
  return slugs.map((slug) => {
    const source = slug === SKILL_NAME ? loadSkillFiles(repoRoot) : loadSubSkillFiles(repoRoot, slug);
    return { slug, installDir: skillInstallRelativeDir(slug, layout), files: rewriteSkillPackageLinks(source, slug, layout) };
  });
}

function loadSubSkillFiles(repoRoot: string, skillName: string): { relPath: string; content: string }[] {
  const skillRoot = join(resolve(repoRoot, SKILLS_ROOT_REL), skillName);
  let stat;
  try {
    stat = statSync(skillRoot);
  } catch (error) {
    throw new Error(
      `Sub-skill source not found at ${skillRoot}. ` +
        `Run from a Serai checkout, or pass --repoRoot to override. ` +
        `(${(error as Error).message})`
    );
  }
  if (!stat.isDirectory()) {
    throw new Error(`Sub-skill source path is not a directory: ${skillRoot}`);
  }
  const files: { relPath: string; content: string }[] = [];
  walk(skillRoot, skillRoot, files);
  if (files.length === 0) throw new Error(`No skill files found under ${skillRoot}.`);
  return files.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/** Relocate only entrypoint links between installed packages; support files stay verbatim. */
function rewriteSkillPackageLinks(
  files: { relPath: string; content: string }[],
  slug: string,
  layout: SkillLayout
): { relPath: string; content: string }[] {
  if (layout === "flat") return files;
  const installedSlugs = new Set<string>(skillsInstalledForLayout(layout));
  return files.map((file) => {
    if (file.relPath !== "SKILL.md") return file;
    const content = file.content.replace(/\.\.\/([a-z0-9-]+)\/SKILL\.md/g, (link, target: string) => {
      if (!installedSlugs.has(target)) return link;
      const targetDir = posix.relative(skillInstallRelativeDir(slug, layout), skillInstallRelativeDir(target, layout));
      return `${targetDir || "."}/SKILL.md`;
    });
    return content === file.content ? file : { ...file, content };
  });
}

function planSkillPackageCopy(
  skillsRoot: string,
  packages: SkillPackage[],
  force: boolean,
  superseded: ReadonlyMap<string, string>
): OnboardFileStep[] {
  return packages.flatMap((pkg) =>
    planSkillCopy(
      join(skillsRoot, ...pkg.installDir.split("/")),
      pkg.files.map((file) => file.relPath === "SKILL.md"
        ? { ...file, content: stampInstalledSkill(file.content, { origin: "shipped-bundle" }) }
        : file),
      force,
      (relPath) => superseded.get(`${pkg.slug}/${relPath}`),
      skillsRoot
    )
  );
}

/** Recognize the other layout's canonical rendering without adopting unrelated edits. */
function supersededSkillContent(repoRoot: string, layout: SkillLayout): Map<string, string> {
  const other: SkillLayout = layout === "nested" ? "flat" : "nested";
  return new Map(loadAllSkillPackages(repoRoot, other).flatMap((pkg) =>
    pkg.files.map((file) => [`${pkg.slug}/${file.relPath}`, file.content] as const)
  ));
}

/**
 * Remove superseded files in either direction only when source, replacement, and
 * router still match the reviewed plan. Edited files and unknown user files survive.
 */
export function planSkillLayoutRemoval(
  skillsRoot: string,
  repoRoot: string,
  layout: SkillLayout,
  /**
   * Omitted ⇒ today's behaviour: any symlink preserves the whole legacy package.
   *
   * Supplied, a MANAGED projection is followed to its canonical file, because a legacy-layout
   * removal through a link Serai planted deletes Serai's OWN superseded file. Leaving this
   * strict once projections exist made `hub doctor`'s `legacy-layout:` drift unclearable —
   * every file reported `skip-exists` and no verb could retire it (review MAJOR-5).
   */
  projection?: SkillProjectionContext
): OnboardFileStep[] {
  const packages = loadAllSkillPackages(repoRoot, layout);
  const previous = loadAllSkillPackages(repoRoot, layout === "nested" ? "flat" : "nested");
  const router = packages.find((pkg) => pkg.slug === SKILL_NAME)!;
  const routerGuard = {
    path: join(skillsRoot, router.installDir, "SKILL.md"),
    content: router.files.find((file) => file.relPath === "SKILL.md")!.content
  };
  const steps: OnboardFileStep[] = [];
  for (const pkg of previous) {
    const replacement = packages.find((entry) => entry.slug === pkg.slug);
    if (!replacement || replacement.installDir === pkg.installDir) continue;
    const legacyDir = join(skillsRoot, pkg.installDir);
    if (!existsSync(legacyDir)) continue;
    const legacyGuard = resolveSkillWriteTarget(legacyDir, skillsRoot, projection);
    const snapshot = legacyGuard.blocked ? undefined : snapshotSkillPackage(legacyGuard.canonicalPath);
    // Before P8, nested domains retained the raw source entrypoint links. Recognize
    // that exact whole-package rendering as well; never mix individual files from
    // different versions or treat an edited/unknown file as installer-owned.
    const renderings = [pkg.files];
    if (layout === "flat") renderings.push(loadSubSkillFiles(repoRoot, pkg.slug));
    const priorFiles = snapshot === undefined ? undefined : renderings.find((files) =>
      Object.keys(snapshot).length === files.length && files.every((file) => snapshot[file.relPath] !== undefined
        && canonicalSkillFileContent(file.relPath, snapshot[file.relPath]!) === canonicalSkillFileContent(file.relPath, file.content)));
    if (snapshot === undefined || priorFiles === undefined) {
      steps.push({
        action: "skip-exists", path: join(legacyDir, "SKILL.md"), content: "",
        reason: `legacy ${layout === "nested" ? "flat" : "nested"} skill package differs from the shipped skill or contains user files/symlinks; preserve the whole package; review it, then delete it by hand`
      });
      continue;
    }
    for (const file of priorFiles) {
      const target = join(legacyDir, file.relPath);
      const guard = resolveSkillWriteTarget(target, skillsRoot, projection);
      if (guard.blocked) {
        steps.push({ action: "skip-exists", path: target, content: file.content, reason: guard.reason ?? "legacy skill path contains a symlink; preserve and review its target manually" });
        continue;
      }
      const existing = readIfExists(guard.canonicalPath);
      if (existing === undefined) continue;
      const replacementFile = replacement.files.find((entry) => entry.relPath === file.relPath);
      if (replacementFile && canonicalSkillFileContent(file.relPath, existing) === canonicalSkillFileContent(file.relPath, file.content)) {
        steps.push({
          action: "remove", path: target, content: "",
          removalGuard: { expectedContentHash: sha(existing),
            replacementPath: join(skillsRoot, replacement.installDir, file.relPath),
            replacementContentHash: sha(canonicalSkillFileContent(replacementFile.relPath, replacementFile.content)),
            replacementRelPath: replacementFile.relPath },
          symlinkRoot: skillsRoot,
          ...(projection ? { projectionRoots: projection.canonicalRoots } : {}),
          ...(guard.projected ? { canonicalPath: guard.canonicalPath } : {}),
          legacyPackage: { path: legacyDir, snapshot, replacements: replacement.files.map((entry) => ({ path: join(skillsRoot, replacement.installDir, entry.relPath), content: entry.content, relPath: entry.relPath })) },
          router: routerGuard,
          reason: `legacy ${layout === "nested" ? "flat" : "nested"} copy superseded by the ${layout} install`
        });
        continue;
      }
      steps.push({
        action: "skip-exists",
        path: target,
        content: file.content,
        reason: `legacy ${layout === "nested" ? "flat" : "nested"} copy differs from the shipped skill; review it, then delete it by hand`
      });
    }
  }
  return steps;
}

/**
 * A skill artifact `relPath` is a stored/wire value (content keys, manifest ids, layout
 * comparisons), so it has one spelling on every host: `/`-separated, relative, and inside its
 * package. A backslash, a drive letter, an absolute path or a `.`/`..`/empty segment is refused
 * rather than normalised — on Windows each of those is a second spelling or a way out of the root.
 *
 * So is a segment Windows reads as a different object than its text names, and it is refused on
 * every host because the value is written on every host: a segment ending in a dot or a space
 * (Win32 strips them, so `SKILL.md.` is `SKILL.md`), a segment containing a colon (a stream of the
 * file before it), and a reserved DOS device name with or without an extension (the device, not a
 * file in the package).
 */
// The lane-claim reader in core (`fleet-lanes/claims.ts`) and the hook tool-path resolver carry
// the same rule; `onboard-skill-layout.test.ts` holds this copy to the claim reader's answers.
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(?: *\..*)?$/i;

export function assertSkillArtifactRelPath(relPath: string): string {
  if (
    relPath.includes("\\") || relPath.includes("\0") || /^[A-Za-z]:/.test(relPath)
    || relPath.split("/").some((segment) =>
      segment === "" || segment === "." || segment === ".."
      || /[. ]$/.test(segment) || segment.includes(":") || WINDOWS_DEVICE_NAME.test(segment))
  ) {
    throw new Error(`Skill artifact path is not a portable package-relative path: ${JSON.stringify(relPath)}`);
  }
  return relPath;
}

/**
 * The `relPath` of `file` under the package `root`. Only the host's own separator is translated:
 * on POSIX a backslash is a legal file-name character, not a separator, so it is never rewritten
 * into a different path — {@link assertSkillArtifactRelPath} refuses it instead.
 */
export function skillArtifactRelPath(
  root: string,
  file: string,
  pathApi: Pick<typeof nativePath, "relative" | "sep"> = nativePath
): string {
  const native = pathApi.relative(root, file);
  return assertSkillArtifactRelPath(pathApi.sep === "/" ? native : native.split(pathApi.sep).join("/"));
}

function walk(root: string, current: string, out: { relPath: string; content: string }[]): void {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const abs = join(current, entry.name);
    if (entry.isDirectory()) {
      walk(root, abs, out);
      continue;
    }
    if (!entry.isFile()) continue;
    out.push({ relPath: skillArtifactRelPath(root, abs), content: readFileSync(abs, "utf8") });
  }
}

function sha(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Projection awareness for the guard sites below.
 *
 * Absent (the default everywhere today) the guards keep their exact historical shape:
 * ANY symlink component refuses the operation. Supplied, a link that
 * {@link managedSymlink} accepts — resolves, links a directory, lands inside a canonical
 * root — is followed to its realpath instead of refused (A6), and everything else still
 * refuses with that link's reason.
 */
export interface SkillProjectionContext {
  canonicalRoots: readonly string[];
  homeDir?: string;
  excludedSlugs?: readonly string[];
}

/**
 * One guard answer for every site that used to call `hasSymlinkWithinRoot` directly:
 * may this path be written, and which real file does the write land on?
 */
export function resolveSkillWriteTarget(
  path: string,
  root: string,
  projection?: SkillProjectionContext
): { blocked: boolean; projected: boolean; canonicalPath: string; reason?: string } {
  if (!projection) {
    return hasSymlinkWithinRoot(path, root)
      ? { blocked: true, projected: true, canonicalPath: resolve(path), reason: "skill path contains a symlink; preserve and review its target manually" }
      : { blocked: false, projected: false, canonicalPath: resolve(path) };
  }
  const resolved = resolveManagedWritePath(path, root, projection.canonicalRoots, {
    ...(projection.homeDir !== undefined ? { homeDir: projection.homeDir } : {}),
    ...(projection.excludedSlugs !== undefined ? { excludedSlugs: projection.excludedSlugs } : {})
  });
  if (resolved.managed) return { blocked: false, projected: resolved.projected, canonicalPath: resolved.canonicalPath };
  // Keep the historical sentence as the stem so callers (and the suites that grep it)
  // still read "symlink"; the managed-symlink verdict is appended as the specific cause.
  return {
    blocked: true,
    projected: resolved.projected,
    canonicalPath: resolved.canonicalPath,
    reason: resolved.reason
      ? `skill path contains an unmanaged symlink; preserve and review its target manually (${resolved.reason})`
      : "skill path contains a symlink; preserve and review its target manually"
  };
}

/**
 * Never let a managed file operation traverse a user-owned link inside its install root.
 *
 * A path outside the root answers `true` (refuse). On Windows `relative()` returns an ABSOLUTE
 * path when the two sit on different drives or UNC shares, which neither starts with `..` nor
 * with `/`, so that case is recognised through `isAbsolute`. The climb also stops at the
 * filesystem root: a path that never meets the boundary (a spelling `relative()` equates but
 * string comparison does not, such as differing drive-letter case) is refused instead of looping.
 */
export function hasSymlinkWithinRoot(
  path: string,
  root: string,
  pathApi: Pick<typeof nativePath, "resolve" | "relative" | "isAbsolute" | "dirname"> = nativePath
): boolean {
  const boundary = pathApi.resolve(root);
  let current = pathApi.resolve(path);
  const rel = pathApi.relative(boundary, current);
  if (rel.startsWith("..") || pathApi.isAbsolute(rel)) return true;
  while (true) {
    try { if (lstatSync(current).isSymbolicLink()) return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (current === boundary) return false;
    const parent = pathApi.dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

/** Complete package snapshot, including hidden/user files. Links are never traversed. */
function snapshotSkillPackage(root: string): Record<string, string> | undefined {
  const files: Record<string, string> = Object.create(null) as Record<string, string>;
  const visit = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) { if (!visit(path)) return false; }
      else if (entry.isFile()) files[skillArtifactRelPath(root, path)] = readFileSync(path, "utf8");
      else return false;
    }
    return true;
  };
  try { return visit(root) ? files : undefined; } catch { return undefined; }
}

export function planSkillCopy(
  targetDir: string,
  files: { relPath: string; content: string }[],
  force: boolean,
  /**
   * Content that, when found on disk, identifies a hub-owned copy this write supersedes (a
   * different layout's rendering of the same file). Matching it is treated as up-to-date-able,
   * not as a local edit — see {@link supersededSkillContent}.
   */
  superseded?: (relPath: string) => string | undefined,
  symlinkRoot: string = targetDir,
  /** Omitted ⇒ today's behaviour: every symlink refuses. See {@link SkillProjectionContext}. */
  projection?: SkillProjectionContext
): OnboardFileStep[] {
  const steps: OnboardFileStep[] = [];
  const observed = new Map<string, string | null>();
  const canonicalPaths = new Map<string, string>();
  for (const file of files) {
    const target = join(targetDir, ...assertSkillArtifactRelPath(file.relPath).split("/"));
    const guard = resolveSkillWriteTarget(target, symlinkRoot, projection);
    if (guard.blocked) {
      steps.push({ action: "skip-exists", path: target, content: file.content, reason: guard.reason ?? "skill path contains a symlink; preserve and review its target manually" });
      continue;
    }
    if (guard.projected) canonicalPaths.set(target, guard.canonicalPath);
    const existing = readIfExists(target);
    observed.set(target, existing ?? null);
    if (existing === undefined) {
      steps.push({ action: "write", path: target, content: file.content, reason: "new skill file" });
      continue;
    }
    if (sameInstalledSkillFile(file.relPath, existing, file.content)) {
      steps.push({ action: "skip-unchanged", path: target, content: file.content, reason: "already up to date" });
      continue;
    }
    if (canonicalSkillFileContent(file.relPath, existing) === canonicalSkillFileContent(file.relPath, file.content)) {
      steps.push({ action: "write", path: target, content: file.content, reason: "refresh skill provenance" });
      continue;
    }
    const stale = superseded?.(file.relPath);
    if (stale !== undefined && canonicalSkillFileContent(file.relPath, existing) === canonicalSkillFileContent(file.relPath, stale)) {
      steps.push({
        action: "write",
        path: target,
        content: file.content,
        reason: "hub-owned copy from the previous skill layout"
      });
      continue;
    }
    if (force) {
      steps.push({ action: "write", path: target, content: file.content, reason: "force overwrite of differing file" });
    } else {
      steps.push({
        action: "skip-exists",
        path: target,
        content: file.content,
        reason: "file exists with different content (use --force to overwrite)"
      });
    }
  }
  return steps.map((step) => ({ ...step, symlinkRoot,
    ...(canonicalPaths.has(step.path) ? { canonicalPath: canonicalPaths.get(step.path)! } : {}),
    ...(step.action === "write" ? { expectedWriteContent: observed.get(step.path) ?? null } : {}) }));
}

/**
 * Projection planting (N11/N12) — the sibling of {@link planSkillCopy} that plants a LINK
 * instead of a copy.
 *
 * Emitted per surface:
 *  - claude-code: `~/.claude/skills/<slug>` → `<canonicalDir>`, plus
 *    `<repo>/.claude/skills/<slug>` → `<repo>/.agents/skills/<slug>` from a PRIMARY
 *    checkout only (a worktree's tree is a lane artifact, never the machine's canonical body).
 *  - hermes: `~/.serai/materialized/hermes/skills/<slug>` → `<canonicalDir>`; the root is
 *    created on demand by apply. `~/.hermes/config.yaml` already names it in
 *    `skills.external_dirs` and is NEVER edited from here (N12).
 *  - codex: nothing — `~/.agents/skills` IS its user-scope root.
 *
 * ADOPT-THEN-REPLACE: a REAL directory already at a projection path is never silently
 * replaced. It runs through `adopt` first; only a `noop`/`converge-local` verdict converts
 * it (whole-directory backup, then one atomic link), and `escalate`/`converge-hub` leaves
 * the real directory in place with a reported reason. All of it lands in ONE step per
 * slug, so a slug can never end up with a real dir and a projection at once — the exact
 * shape that makes hermes refuse "Ambiguous skill name".
 */
export function planSkillProjection(input: {
  homeDir: string;
  surface: OnboardSurface;
  slug: string;
  canonicalDir: string;
  /** Primary checkout; a worktree contributes no repo projection. */
  repoRoot?: string;
  /** ISO timestamp; names the backup run directory. */
  now: string;
  /**
   * Verdict for a real directory sitting at a projection path. Defaults to
   * {@link localOnlyAdoptionVerdict} (bytes-equal ⇒ `noop`, otherwise `escalate`).
   *
   * A hub-connected caller or reconciler pass (such as `planReconcile`) may pass its
   * verdict callback here so projection adoption aligns with the hub sync verdict.
   */
  adopt?: (input: { path: string; canonicalDir: string; slug: string }) => ProjectionAdoptionVerdict;
  /**
   * Names the backup directory. Defaults to the full timestamp, NOT the date: two
   * adoptions of the same slug on the same day must not overlay each other's backup.
   */
  runId?: string;
  /** Host `HERMES_HOME` selection (see `hermesHomeDir`). */
  hermesHome?: string;
}): OnboardFileStep[] {
  const adopt = input.adopt ?? localOnlyAdoptionVerdict;
  const groups = projectionTargetGroups(input.homeDir, input.surface, input.slug, input.canonicalDir, input.repoRoot, input);
  const steps: OnboardFileStep[] = [];
  for (const [index, group] of groups.entries()) {
    // One id per GROUP, not per surface: claude-code's personal and repo scope are separate
    // groups and must not block each other, while hermes' two paths share one id and
    // therefore one fate at apply time.
    const groupId = `${input.surface}:${input.slug}:${index}`;
    const decisions = group.targets.map((target) => decideProjectionTarget({
      ...target,
      slug: input.slug,
      homeDir: input.homeDir,
      surface: input.surface,
      now: input.now,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      adopt
    }));
    // All-or-nothing inside a group (N11/N12): if ANY target in it refuses, plant NOTHING
    // for the group. On hermes the group is {its own skills root, the materialized
    // external root} and a half-conversion is exactly spike CASE B — a real dir plus a
    // projection for one slug makes `skill_view` refuse "Ambiguous skill name" while the
    // index still lists it once.
    const blocked = decisions.filter((decision) => decision.step.action === "skip-exists");
    if (blocked.length === 0) {
      // Order is load-bearing, so ENFORCE it here rather than inherit it from the target
      // list: the ADOPTING step (the only one that destroys anything, and the only one that
      // takes a backup) must be applied before the purely additive links. A real directory
      // at the MATERIALIZED root instead of the host's own root — reachable, e.g. a drain
      // that writes `~/.serai/materialized/hermes/skills` — would otherwise emit the adopt
      // second, land the additive link first, fail the adopt, and leave
      // `ownRoot=link materialized=REALDIR` = two candidates = spike CASE B again. `sort` is
      // stable per spec, so same-kind steps keep their planner order. Combined with
      // abort-on-first-error this leaves only the two unambiguous outcomes documented on
      // {@link applyProjectionStep}.
      const ordered = decisions
        .map((decision) => ({
          ...decision.step,
          ...(decision.step.action === "symlink" ? { group: groupId } : {})
        }))
        .sort((left, right) => Number(Boolean(right.replacesRealDir)) - Number(Boolean(left.replacesRealDir)));
      steps.push(...ordered);
      continue;
    }
    for (const decision of decisions) {
      steps.push(decision.step.action === "skip-exists"
        ? decision.step
        : {
            action: "skip-exists",
            path: decision.step.path,
            content: "",
            ...(decision.step.target !== undefined ? { target: decision.step.target } : {}),
            reason: `held back: ${group.label} projects ${input.slug} as one unit and ${blocked[0]!.step.path} is not ready (${blocked[0]!.step.reason})`
          });
    }
  }
  return steps;
}

/**
 * Where a surface projects one slug, and which of those paths must move together.
 *
 * **hermes is two paths, one unit.** `~/.hermes/skills/<slug>` is where the 20 shipped
 * slugs actually live today (`skillInstallDir(hermes)`), and
 * `~/.serai/materialized/hermes/skills/<slug>` is the `skills.external_dirs` entry. Hermes
 * dedupes candidates by `Path.resolve()` (`tools/skills_tool.py:319-357`), so BOTH pointing
 * at the same canonical directory is one candidate — spike CASE C, proven to load. Leaving
 * the real dir while planting the external link is CASE B and breaks the slug.
 *
 * **claude-code is two independent paths.** The spike probed a personal symlink and a real
 * repo-scope copy of the same slug simultaneously and `init.skills[]` still listed it ONCE
 * (§3.2), so personal and repo scope do not need to move together.
 */
function projectionTargetGroups(
  homeDir: string,
  surface: OnboardSurface,
  slug: string,
  canonicalDir: string,
  repoRoot?: string,
  options: { hermesHome?: string } = {}
): { label: string; targets: { path: string; target: string }[] }[] {
  if (surface === "hermes") {
    const targets = [
      { path: join(hermesHomeDir(resolve(homeDir), options), "skills", slug), target: canonicalDir },
      ...(projectionPathForSurface(homeDir, surface, slug)
        ? [{ path: projectionPathForSurface(homeDir, surface, slug)!, target: canonicalDir }]
        : [])
    ];
    return [{ label: "hermes", targets }];
  }
  const groups: { label: string; targets: { path: string; target: string }[] }[] = [];
  const homeProjection = projectionPathForSurface(homeDir, surface, slug);
  if (homeProjection) groups.push({ label: `${surface} personal scope`, targets: [{ path: homeProjection, target: canonicalDir }] });
  if (repoRoot) {
    const repoProjection = repoProjectionPathForSurface(repoRoot, surface, slug);
    if (repoProjection) {
      groups.push({
        label: `${surface} repo scope`,
        targets: [{ path: repoProjection, target: join(repoRoot, SKILLS_ROOT_REL, slug) }]
      });
    }
  }
  return groups;
}

function decideProjectionTarget(input: {
  path: string;
  target: string;
  slug: string;
  homeDir: string;
  surface: OnboardSurface;
  now: string;
  runId?: string;
  adopt: (input: { path: string; canonicalDir: string; slug: string }) => ProjectionAdoptionVerdict;
}): { step: OnboardFileStep } {
  const { path, target } = input;
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    const current = readLinkTarget(path);
    if (current !== undefined && resolve(dirname(path), current) === resolve(target)) {
      return { step: { action: "skip-unchanged", path, content: "", target, reason: "projection already points at the canonical skill", expectedLinkTarget: current } };
    }
    const verdict = managedSymlink(path, [dirname(resolve(target))], { homeDir: input.homeDir });
    if (!verdict.managed) {
      return { step: { action: "skip-exists", path, content: "", target, reason: `${verdict.detail}; preserve and review it manually` } };
    }
    return { step: { action: "symlink", path, content: "", target, expectedLinkTarget: current ?? null, reason: "repoint the managed projection at the canonical skill" } };
  }
  if (existing) {
    if (!existing.isDirectory()) {
      return { step: { action: "skip-exists", path, content: "", target, reason: "projection path is occupied by a file; review and remove it by hand" } };
    }
    const verdict = input.adopt({ path, canonicalDir: target, slug: input.slug });
    if (verdict.verdict !== "noop" && verdict.verdict !== "converge-local") {
      return {
        step: {
          action: "skip-exists",
          path,
          content: "",
          target,
          reason: `local copy needs ${verdict.verdict} before it can be projected: ${verdict.reason}`
        }
      };
    }
    return {
      step: {
        action: "symlink",
        path,
        content: "",
        target,
        expectedLinkTarget: null,
        replacesRealDir: { path, backupDir: projectionBackupDir(input.homeDir, input.now, input.surface, input.slug, input.runId) },
        reason: `adopted local copy (${verdict.verdict}); replacing it with the canonical projection`
      }
    };
  }
  return { step: { action: "symlink", path, content: "", target, expectedLinkTarget: null, reason: "plant the canonical skill projection" } };
}

export interface ProjectionAdoptionVerdict {
  verdict: "noop" | "converge-local" | "converge-hub" | "escalate";
  reason: string;
}

/**
 * `~/.serai/backups/projection-<runId>/<surface>/<slug>` (brief §4).
 *
 * The run key defaults to the sanitized full timestamp, not the date: `cpSync(force:true)`
 * overlays an existing backup, so a date-keyed directory would let the second adoption of a
 * slug on the same day destroy the first adoption's preserved bytes.
 */
export function projectionBackupDir(
  homeDir: string,
  now: string,
  surface: OnboardSurface,
  slug: string,
  runId?: string
): string {
  const key = (runId ?? now).replace(/[:.]/g, "-") || "unknown-run";
  return join(homeDir, ".serai", "backups", `projection-${key}`, surface, slug);
}

function readLinkTarget(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Offline adoption verdict: a real projection-path directory whose entrypoint matches the
 * canonical body (modulo the provenance stamp) is a `noop` and may be replaced by the
 * link; anything else `escalate`s and keeps its bytes. Deliberately conservative — this
 * lane cannot reach the hub, and a wrong `noop` deletes a local edit.
 */
export function localOnlyAdoptionVerdict(input: { path: string; canonicalDir: string; slug: string }): ProjectionAdoptionVerdict {
  const local = readIfExists(join(input.path, "SKILL.md"));
  const canonical = readIfExists(join(input.canonicalDir, "SKILL.md"));
  if (canonical === undefined) return { verdict: "escalate", reason: "no canonical body to project" };
  if (local === undefined) return { verdict: "escalate", reason: "local directory has no SKILL.md entrypoint" };
  if (canonicalSkillFileContent("SKILL.md", local) === canonicalSkillFileContent("SKILL.md", canonical)) {
    return { verdict: "noop", reason: "local copy matches the canonical body" };
  }
  return { verdict: "escalate", reason: "local copy differs from the canonical body; reconcile it before projecting" };
}

function claudeCodeHookSnippet(): OnboardSnippet {
  const config = {
    hooks: {
      SessionStart: [
        {
          matcher: "startup|resume|clear|compact",
          hooks: [{ type: "command", command: "hub session-start --surface claude-code --harness" }]
        }
      ],
      UserPromptSubmit: [
        { hooks: [{ type: "command", command: "hub hook-prompt --surface claude-code --harness" }] }
      ],
      PreToolUse: [
        {
          matcher: CLAUDE_CODE_PRETOOL_MATCHER,
          hooks: [{ type: "command", command: "hub hook-pretool --surface claude-code --harness" }]
        }
      ],
      PostToolUse: [
        { matcher: CLAUDE_CODE_POSTTOOL_MATCHER, hooks: [{ type: "command", command: "hub hook-posttool --surface claude-code --harness" }] }
      ],
      Stop: [{ hooks: [{ type: "command", command: "hub hook-stop --surface claude-code --harness" }] }],
      PreCompact: [{ hooks: [{ type: "command", command: "hub hook-precompact --surface claude-code --harness" }] }],
      PostCompact: [{ hooks: [{ type: "command", command: "hub hook-postcompact --surface claude-code --harness" }] }]
    }
  };
  const note =
    "// `hub connect` writes these for you. Every hook is a binding `command` hook that runs the\n" +
    "// CLI in --harness mode: SessionStart injects the scope-aware governance envelope, the rest\n" +
    "// return a real deny/ask at the wire. All derive the enrolled scope from .serai/config.json\n" +
    "// + ~/.serai/agent.json at fire time. `hub connect` writes resolved commands for the\n" +
    "// current machine; manual copies need `hub` on PATH or an absolute shim path.\n";
  return {
    label: "Recommended hooks (merge into ~/.claude/settings.json)",
    language: "json",
    content: `${note}${JSON.stringify(config, null, 2)}`
  };
}

function codexHookSnippet(): OnboardSnippet {
  // Mirror ensureCodexConfig's ELEVEN events exactly (full literals, not a helper, so the
  // cli.test.ts snippet-alignment guard greps each startup/hook `--harness` command). The
  // prior manual snippet listed only six and omitted the MCP server + the hook-trust step,
  // so a user who hand-followed it got an inert, half-wired Codex.
  const hooks = {
    SessionStart: [{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "hub session-start --surface codex --harness" }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "hub hook-prompt --surface codex --harness" }] }],
    PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-pretool --surface codex --harness" }] }],
    PermissionRequest: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-permission-request --surface codex --harness" }] }],
    PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-posttool --surface codex --harness" }] }],
    Stop: [{ hooks: [{ type: "command", command: "hub hook-stop --surface codex --harness" }] }],
    SessionEnd: [{ hooks: [{ type: "command", command: "hub hook-session-end --surface codex --harness" }] }],
    PreCompact: [{ hooks: [{ type: "command", command: "hub hook-precompact --surface codex --harness" }] }],
    PostCompact: [{ hooks: [{ type: "command", command: "hub hook-postcompact --surface codex --harness" }] }],
    SubagentStart: [{ hooks: [{ type: "command", command: "hub hook-subagent-start --surface codex --harness" }] }],
    SubagentStop: [{ hooks: [{ type: "command", command: "hub hook-subagent-stop --surface codex --harness" }] }]
  };
  const lines = [
    "# Append to ~/.codex/hooks.json (or merge an existing hooks block).",
    "# `hub connect` writes all of this for you; this is the manual/audit form.",
    JSON.stringify({ hooks }, null, 2),
    "",
    "# Then in ~/.codex/config.toml ensure the hooks feature, the approval policy, and the",
    "# serai MCP server are present:",
    "[features]",
    "hooks = true",
    "",
    "# approval_policy MUST be \"on-request\" — the only value that makes Codex fire the",
    "# PermissionRequest hook so the hub answers approvals. \"never\" bypasses the gate.",
    'approval_policy = "on-request"',
    "",
    "# Register the MCP server so Codex sessions can reach hub_* tools. Keep the non-secret",
    "# process surface stamp: launcher metadata, never request input, selects repo binding.",
    "# (`hub connect` bakes the resolved absolute path for dev/build installs; `hub` shown here.)",
    "[mcp_servers.serai]",
    'command = "hub"',
    'args = ["mcp", "serve"]',
    "",
    "[mcp_servers.serai.env]",
    'SERAI_MCP_SURFACE = "codex"',
    "",
    "# IMPORTANT — Codex will NOT run these command hooks until you TRUST them. `[features]",
    "# hooks = true` only enables the feature; untrusted hooks stay inert. After writing",
    "# hooks.json, open Codex and run `/hooks` to review and trust the Serai hooks (or launch",
    "# Codex once with `--dangerously-bypass-hook-trust`). Project-local hooks need project trust too."
  ];
  return {
    label: "Recommended hooks (~/.codex/hooks.json + ~/.codex/config.toml)",
    language: "text",
    content: lines.join("\n")
  };
}

const CODEX_BUG_WATCH = [
  "openai/codex#21639 — hooks may stop firing after Codex Desktop update; run `hub doctor` (checks the SessionStart/PreToolUse/Stop/PreCompact hooks + MCP server) or trigger a known hook to verify.",
  "openai/codex#17532 — repo-local .codex/config.toml hooks may not fire in interactive sessions; prefer ~/.codex/ user scope."
];

function hermesHookSnippet(): OnboardSnippet {
  return {
    label: "Hermes managed plugin",
    language: "text",
    content: [
      "# `hub connect --surfaces hermes` installs and enables the native serai-hermes plugin,",
      "# writes its project-neutral ~/.hermes/serai.json command contract, and registers the",
      "# surface-stamped serai MCP server in ~/.hermes/config.yaml. Restart an open Hermes",
      "# process after connect/update so the managed plugin and MCP server are discovered."
    ].join("\n")
  };
}

function hermesSkillsConfigSnippet(skillDir: string): OnboardSnippet {
  return {
    label: "Hermes skill path",
    language: "text",
    content: `The Serai bootstrap skill is installed under ${skillDir}; Hermes discovers it alongside the managed serai-hermes plugin.`
  };
}

function uniqueSurfaces(values: OnboardSurface[]): OnboardSurface[] {
  return Array.from(new Set(values));
}

/**
 * Detection must never throw: it runs on the SessionStart hot path of every surface. An invalid
 * `HERMES_HOME` therefore reads as "no Hermes home here" for DETECTION only — every path that
 * actually resolves the Hermes home (`hermesHomeDir`) still refuses the bad value, and `hub
 * connect` validates the selection up front so it is never skipped silently.
 */
function hermesInstallPresent(homeDir: string, options: FlowlyPathOptions = {}): boolean {
  try {
    return existsSync(hermesHomeDir(homeDir, options));
  } catch {
    return false;
  }
}

function pathExists(...parts: string[]): boolean {
  return existsSync(join(...parts));
}

export function detectOnboardSurfaces(homeDir: string, options: FlowlyPathOptions = {}): OnboardSurface[] {
  const detected: OnboardSurface[] = [];
  if (
    pathExists(homeDir, ".codex") ||
    pathExists(homeDir, ".agents", "skills", SKILL_NAME) ||
    pathExists(homeDir, ".serai", "skills", SKILL_NAME) // legacy install location (pre-R13)
  ) {
    detected.push("codex");
  }
  if (pathExists(homeDir, ".claude") || pathExists(homeDir, ".claude.json")) detected.push("claude-code");
  if (hermesInstallPresent(homeDir, options) || pathExists(homeDir, ".config", "hermes")) detected.push("hermes");
  if (flowlyInstallPresent(homeDir, options)) detected.push("flowly");
  return uniqueSurfaces(detected);
}

export function parseConnectSurfaces(value: string | undefined, detected: OnboardSurface[]): OnboardSurface[] {
  if (!value || value === "auto") return detected.length ? detected : ["codex"];
  if (value === "all") return ["codex", "claude-code", "hermes", "flowly", "mcp"];
  return uniqueSurfaces(
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => assertOnboardSurface(item))
  );
}

function sourceCandidate(input: {
  kind: ConnectSourceKind;
  name: string;
  alias: string;
  path: string;
  existsPath?: string;
  includeGlobs?: string[];
  indexStrategy?: "watch" | "manual";
}): ConnectContextSource {
  const exists = existsSync(input.existsPath ?? input.path);
  return {
    kind: input.kind,
    name: input.name,
    rootUri: pathToFileURL(input.path).toString(),
    path: input.path,
    type: "markdown-folder",
    alias: input.alias,
    includeGlobs: input.includeGlobs ?? ["**/*.md"],
    excludeGlobs: ["**/.mcp.json", "**/.env*", "**/.git/**", "**/node_modules/**", "**/.next/**", "**/dist/**", "**/coverage/**"],
    indexStrategy: input.indexStrategy ?? "manual",
    status: exists ? "detected" : "missing"
  };
}

export function discoverConnectContextSources(homeDir: string, projectRoot: string, surfaces: OnboardSurface[], options: FlowlyPathOptions = {}): ConnectContextSource[] {
  const candidates: ConnectContextSource[] = [
    sourceCandidate({
      kind: "agent-doc",
      name: "Project AGENTS.md",
      alias: "project-agents",
      path: projectRoot,
      existsPath: join(projectRoot, "AGENTS.md"),
      includeGlobs: ["AGENTS.md"],
      indexStrategy: "watch"
    }),
    sourceCandidate({
      kind: "agent-doc",
      name: "Project CLAUDE.md",
      alias: "project-claude",
      path: projectRoot,
      existsPath: join(projectRoot, "CLAUDE.md"),
      includeGlobs: ["CLAUDE.md"],
      indexStrategy: "watch"
    }),
    sourceCandidate({
      kind: "agent-doc",
      name: "Project agents.md",
      alias: "project-agents-lowercase",
      path: projectRoot,
      existsPath: join(projectRoot, "agents.md"),
      includeGlobs: ["agents.md"],
      indexStrategy: "watch"
    }),
    sourceCandidate({
      kind: "agent-doc",
      name: "Project agent.md",
      alias: "project-agent-lowercase",
      path: projectRoot,
      existsPath: join(projectRoot, "agent.md"),
      includeGlobs: ["agent.md"],
      indexStrategy: "watch"
    })
  ];

  if (surfaces.includes("codex")) {
    candidates.push(
      sourceCandidate({
        kind: "managed-memory",
        name: "Codex managed memories",
        alias: "codex-memories",
        path: join(homeDir, ".codex", "memories")
      })
    );
  }

  if (surfaces.includes("claude-code")) {
    candidates.push(
      sourceCandidate({
        kind: "agent-doc",
        name: "Claude global instructions",
        alias: "claude-global",
        path: join(homeDir, ".claude"),
        existsPath: join(homeDir, ".claude", "CLAUDE.md"),
        includeGlobs: ["CLAUDE.md"]
      }),
      sourceCandidate({
        kind: "managed-memory",
        name: "Claude managed memories",
        alias: "claude-memories",
        path: join(homeDir, ".claude", "memories")
      }),
      sourceCandidate({
        kind: "managed-memory",
        name: "Claude memory folder",
        alias: "claude-memory",
        path: join(homeDir, ".claude", "memory")
      })
    );
  }

  if (surfaces.includes("hermes")) {
    candidates.push(
      sourceCandidate({
        kind: "managed-memory",
        name: "Hermes managed memories",
        alias: "hermes-memories",
        path: join(hermesHomeDir(homeDir, options), "memories")
      }),
      sourceCandidate({
        kind: "agent-doc",
        name: "Hermes Soul",
        alias: "hermes-soul",
        path: hermesHomeDir(homeDir, options),
        existsPath: join(hermesHomeDir(homeDir, options), "SOUL.md"),
        includeGlobs: ["SOUL.md"]
      })
    );
  }

  if (surfaces.includes("flowly")) {
    candidates.push(
      sourceCandidate({
        kind: "managed-memory",
        name: "Flowly workspace memory",
        alias: "flowly-memory",
        path: join(options.flowlyHome ?? flowlyHomeDir(homeDir), "workspace", "memory")
      })
    );
  }

  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.rootUri}:${candidate.alias}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function planOnboard(options: OnboardOptions): OnboardPlan {
  const layout = resolveSkillLayout(options.homeDir, options.skillLayout);
  const packages = options.surface === "mcp" ? [] : loadAllSkillPackages(options.repoRoot, layout);
  const superseded = options.surface === "mcp"
    ? new Map<string, string>()
    : supersededSkillContent(options.repoRoot, layout);
  const planPackages = (skillsRoot: string): OnboardFileStep[] => [
    ...planSkillPackageCopy(skillsRoot, packages, options.force === true, superseded),
    ...planSkillLayoutRemoval(skillsRoot, options.repoRoot, layout)
  ];

  switch (options.surface) {
    case "claude-code": {
      const skillDir = join(options.homeDir, ".claude", "skills", SKILL_NAME);
      const steps = planPackages(dirname(skillDir));
      return {
        surface: options.surface,
        homeDir: options.homeDir,
        steps,
        snippets: [claudeCodeHookSnippet()],
        nextSteps: [
          `Skill installed at ${skillDir}.`,
          "Restart Claude Code (or run /skills to refresh) so the skill becomes discoverable.",
          "Register with `hub connect --surfaces claude-code` (preferred), or set `SERAI_MCP_SURFACE=claude-code` in the manual MCP server entry; then restart Claude Code.",
          "Once the MCP server is wired, merge the recommended hooks snippet into ~/.claude/settings.json to enable per-tool governance."
        ],
        bugWatch: []
      };
    }
    case "codex": {
      const skillDir = join(codexUserSkillRoot(options.homeDir), SKILL_NAME);
      const steps = planPackages(dirname(skillDir));
      return {
        surface: options.surface,
        homeDir: options.homeDir,
        steps,
        snippets: [codexHookSnippet()],
        nextSteps: [
          `Skill installed at ${skillDir} (Codex auto-discovers it under ~/.agents/skills — no explicit skill-config registration needed).`,
          "Set `[features] hooks = true` in ~/.codex/config.toml (defensive against future default flips).",
          "Set `approval_policy = \"on-request\"` so PermissionRequest defers to hub-mediated approvals.",
          "Trust the hooks: run `/hooks` in Codex to review and trust the Serai hooks — `[features] hooks = true` only enables the feature, so Codex leaves untrusted command hooks INERT until you trust them (or launch once with `--dangerously-bypass-hook-trust`).",
          "Restart Codex CLI; the skill activates via progressive disclosure when the agent reasons about hub primitives."
        ],
        bugWatch: CODEX_BUG_WATCH
      };
    }
    case "flowly": {
      const flowlyHome = options.flowlyHome ?? flowlyHomeDir(options.homeDir);
      const skillDir = join(flowlyHome, "skills", SKILL_NAME);
      const steps = planPackages(dirname(skillDir));
      return {
        surface: options.surface,
        homeDir: options.homeDir,
        steps,
        snippets: [
          {
            label: `Flowly MCP registration (${join(flowlyHome, "config.json")})`,
            language: "json",
            content: JSON.stringify({
              mcpServers: {
                serai: {
                  command: "hub",
                  args: ["mcp", "serve"],
                  env: { SERAI_MCP_SURFACE: "flowly" }
                }
              }
            }, null, 2)
          }
        ],
        nextSteps: [
          `Skill installed at ${skillDir}.`,
          "Restart Flowly so it reloads managed skills and the surface-stamped Serai MCP server.",
          "Use `hub doctor --surface flowly` after restart to verify the skill, MCP registration, token, and repo binding.",
          "Flowly uses the MCP + skill contract; it does not expose an external lifecycle-hook config for Serai to merge."
        ],
        bugWatch: []
      };
    }
    case "mcp": {
      return {
        surface: options.surface,
        homeDir: options.homeDir,
        steps: [],
        snippets: [
          {
            label: "MCP onboarding",
            language: "text",
            content:
              "MCP clients receive the bootstrap skill via the hub_get_agent_first_contract tool.\n" +
              "No filesystem install is required. For supported filesystem clients, prefer\n" +
              "`hub connect --surfaces <surface>`. For manual stdio registration, configure\n" +
              "command `hub`, args `[\"mcp\", \"serve\"]`, and env\n" +
              "`SERAI_MCP_SURFACE=<intended-client-surface>` before session start."
          }
        ],
        nextSteps: [
          "Register the Serai MCP server with a trusted `SERAI_MCP_SURFACE` env stamp in your client (for example, ChatGPT Desktop or Claude Desktop).",
          "Invoke hub_get_agent_first_contract once per session to receive the bootstrap context."
        ],
        bugWatch: []
      };
    }
    case "hermes": {
      const skillDir = join(hermesHomeDir(options.homeDir, options), "skills", SKILL_NAME);
      const steps = planPackages(dirname(skillDir));
      return {
        surface: options.surface,
        homeDir: options.homeDir,
        steps,
        snippets: [hermesSkillsConfigSnippet(skillDir), hermesHookSnippet()],
        nextSteps: [
          `Skill installed at ${skillDir}.`,
          "Restart Hermes so the managed serai-hermes plugin, bootstrap skill, and MCP server load.",
          "Use `hub doctor --surface hermes` after restart to verify the managed contract and runtime observation.",
          "Enable heartbeat/webhook events only for liveness and missed-event recovery."
        ],
        bugWatch: []
      };
    }
  }
}

export function planConnect(options: {
  homeDir: string;
  repoRoot: string;
  projectRoot?: string;
  surfaces?: string;
  force?: boolean;
  skillLayout?: SkillLayout;
} & FlowlyPathOptions): ConnectPlan {
  const detectedSurfaces = detectOnboardSurfaces(options.homeDir, options);
  const surfaces = parseConnectSurfaces(options.surfaces, detectedSurfaces);
  const skillLayout = resolveSkillLayout(options.homeDir, options.skillLayout);
  const surfacePlans = surfaces.map((surface) =>
    summarizeOnboardPlan(planOnboard({
      surface,
      homeDir: options.homeDir,
      repoRoot: options.repoRoot,
      force: options.force,
      skillLayout,
      flowlyHome: options.flowlyHome, hermesHome: options.hermesHome
    }))
  );
  const projectRoot = options.projectRoot ?? options.repoRoot;
  const contextSources = discoverConnectContextSources(options.homeDir, projectRoot, surfaces, options);
  const detectedSources = contextSources.filter((source) => source.status === "detected");
  const warnings: string[] = [];
  if (detectedSurfaces.length === 0 && !options.surfaces) {
    warnings.push("No existing agent config folders were detected; defaulting to Codex so the first surface can connect.");
  }
  if (detectedSources.length === 0) {
    warnings.push("No CLAUDE.md/AGENTS.md or managed memory folders were found; connect will still install the agent harness.");
  }

  return {
    surfaces,
    detectedSurfaces,
    skillLayout,
    subSkillInstallPath: skillInstallRelativeDir("<slug>", skillLayout),
    surfacePlans,
    contextSources,
    verificationCommands: surfaces.flatMap((surface) => [
      `hub agent-first --surface ${surface} --json`,
      `hub identify-agent --surface ${surface} --json`,
      `hub context --surface ${surface} --task "${CONNECT_VERIFICATION_TASK}" --json`,
      `hub session-start --surface ${surface} --task "${CONNECT_VERIFICATION_TASK}" --json`
    ]),
    nextSteps: [
      "Restart any already-open agent clients so fresh skills, hooks, and the serai MCP server load.",
      "Run `hub doctor --json` to confirm every surface reports wired: true.",
      "Start working. The agent should fetch context and use hub policy/receipts before meaningful actions."
    ],
    bugWatch: surfacePlans.flatMap((plan) => plan.bugWatch),
    warnings
  };
}

export function applyOnboardPlan(plan: OnboardPlan): OnboardApplyResult {
  const written: string[] = [];
  const skipped: string[] = [];
  const removed: string[] = [];
  const errors: { path: string; message: string }[] = [];
  const checkedLegacyPackages = new Set<string>();
  const blockedLegacyPackages = new Set<string>();
  /**
   * Groups whose first failure has already happened. Recorded as an error rather than a
   * silent skip so a caller that inspects `errors` (every one of them does) sees that the
   * unit did not complete.
   */
  const failedGroups = new Set<string>();
  const failStep = (step: OnboardFileStep, message: string): void => {
    if (step.group) failedGroups.add(step.group);
    errors.push({ path: step.path, message });
  };

  for (const step of plan.steps) {
    if (step.group && failedGroups.has(step.group)) {
      errors.push({
        path: step.path,
        message: "An earlier step of this all-or-nothing projection unit failed; refusing to apply the rest of it."
      });
      continue;
    }
    if (step.action === "write") {
      try {
        // A step that planned through a MANAGED projection carries its canonical target;
        // re-checking with the raw lstat walk would refuse the very link Serai planted.
        if (step.symlinkRoot && step.canonicalPath === undefined && hasSymlinkWithinRoot(step.path, step.symlinkRoot)) {
          throw new Error("Skill path changed to a symlink after planning; preserving its target.");
        }
        if (step.canonicalPath !== undefined && projectionWriteKey(step.path) !== step.canonicalPath) {
          throw new Error("Skill projection retargeted after planning; preserving its target.");
        }
        const target = step.canonicalPath ?? step.path;
        if (step.expectedWriteContent !== undefined && (readIfExists(target) ?? null) !== step.expectedWriteContent) {
          throw new Error("Skill file changed after planning; preserving the file.");
        }
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, step.content, "utf8");
        written.push(step.path);
      } catch (error) {
        failStep(step, (error as Error).message);
      }
      continue;
    }
    if (step.action === "symlink") {
      try {
        applyProjectionStep(step);
        written.push(step.path);
      } catch (error) {
        failStep(step, (error as Error).message);
      }
      continue;
    }
    if (step.action === "remove") {
      try {
        const guard = step.removalGuard;
        if (!guard) throw new Error("Removal lacks frozen content and replacement guards; re-plan the install.");
        const stepProjection = step.projectionRoots
          ? { canonicalRoots: step.projectionRoots, homeDir: plan.homeDir }
          : undefined;
        if (step.symlinkRoot && [step.path, guard.replacementPath, step.router?.path]
          .some((path) => path && resolveSkillWriteTarget(path, step.symlinkRoot!, stepProjection).blocked)) {
          throw new Error("Migration path contains a symlink; preserving its target.");
        }
        if (step.legacyPackage) {
          const legacy = step.legacyPackage;
          if (!checkedLegacyPackages.has(legacy.path)) {
            checkedLegacyPackages.add(legacy.path);
            // Keep the package blocked if any read throws, not just if a comparison fails.
            blockedLegacyPackages.add(legacy.path);
            // Snapshot the REAL directory: under a managed projection `legacy.path` is the
            // link and `snapshotSkillPackage` refuses to traverse one.
            const legacyTarget = step.symlinkRoot
              ? resolveSkillWriteTarget(legacy.path, step.symlinkRoot, stepProjection)
              : undefined;
            const snapshot = legacyTarget?.blocked === true
              ? undefined
              : snapshotSkillPackage(legacyTarget?.canonicalPath ?? legacy.path);
            const originalMatches = snapshot !== undefined
              && Object.keys(snapshot).length === Object.keys(legacy.snapshot).length
              && Object.entries(legacy.snapshot).every(([path, content]) => snapshot[path] === content);
            const replacementsMatch = legacy.replacements.every((entry) => {
              const entryGuard = step.symlinkRoot
                ? resolveSkillWriteTarget(entry.path, step.symlinkRoot, stepProjection)
                : undefined;
              if (entryGuard?.blocked) return false;
              return sameInstalledSkillFile(entry.relPath, readIfExists(entryGuard?.canonicalPath ?? entry.path) ?? "", entry.content);
            });
            if (originalMatches && replacementsMatch) blockedLegacyPackages.delete(legacy.path);
          }
          if (blockedLegacyPackages.has(legacy.path)) throw new Error("Migration package changed after planning; preserving the entire package.");
        }
        if (step.router && !sameInstalledSkillFile("SKILL.md", readIfExists(step.router.path) ?? "", step.router.content)) {
          throw new Error("Migration router is missing or edited; preserving the legacy file.");
        }
        // Remove the canonical file when the step was planned through a managed projection:
        // the legacy copy superseded by the new layout is Serai's own file on the other side
        // of the link, and `step.path` is only how this surface sees it.
        const removeTarget = step.canonicalPath ?? step.path;
        const original = lstatSync(removeTarget, { throwIfNoEntry: false });
        if (!original) {
          skipped.push(step.path);
          continue;
        }
        if (!original.isFile() || sha(readFileSync(removeTarget, "utf8")) !== guard.expectedContentHash) {
          throw new Error("Legacy flat copy changed since planning; preserved it instead of removing it.");
        }
        const replacementTarget = step.symlinkRoot
          ? resolveSkillWriteTarget(guard.replacementPath, step.symlinkRoot, stepProjection).canonicalPath
          : guard.replacementPath;
        const replacement = lstatSync(replacementTarget, { throwIfNoEntry: false });
        if (!replacement?.isFile() || sha(canonicalSkillFileContent(guard.replacementRelPath, readFileSync(replacementTarget, "utf8"))) !== guard.replacementContentHash) {
          throw new Error("Nested replacement is missing or differs from the plan; preserved the legacy flat copy.");
        }
        rmSync(removeTarget, { force: true });
        removed.push(removeTarget);
      } catch (error) {
        failStep(step, (error as Error).message);
      }
      continue;
    }
    skipped.push(step.path);
  }

  // A directory emptied by the migration is itself the thing that shows up in the harness
  // skill listing, so pruning it is part of the removal, not cosmetic cleanup. Non-recursive
  // and error-tolerant: a directory that still holds a locally-modified file stays.
  for (const dir of new Set(removed.map((path) => dirname(path)))) {
    pruneEmptyDirsUpward(dir);
  }

  return { surface: plan.surface, written, skipped, removed, errors };
}

/**
 * Execute one `symlink` step: TOCTOU re-check, whole-directory backup of an adopted real
 * copy, then ONE atomic link (create at a tmp name, rename over). The rename is what makes
 * a SINGLE step all-or-nothing: a slug is never observable as "real dir removed, link not
 * yet planted".
 *
 * Unit-level atomicity is the caller's job and is **abort-on-first-error, not rollback**
 * ({@link OnboardFileStep.group}). Deliberate, because ordering makes rollback pointless
 * here: `planSkillProjection` SORTS each group so the adopting step (retire a real dir,
 * backup first) always runs before the additive links — enforced there, not assumed from the
 * target order — so only two outcomes are reachable and neither is ambiguous —
 *
 *  1. the adopting step fails ⇒ the rest of the unit is refused ⇒ the real directory stays,
 *     no link anywhere, host candidate count **1**;
 *  2. the adopting step succeeds and a later link fails ⇒ the adopted path is a link to the
 *     canonical body, the external root has nothing, host candidate count **1**.
 *
 * Rolling (1) back is a no-op and rolling (2) back would mean deleting a correct link and
 * re-materialising a directory from a backup — a destructive operation that buys no
 * ambiguity guarantee, while the next pass re-plans the missing link idempotently. Both
 * outcomes are pinned by tests.
 */
function applyProjectionStep(step: OnboardFileStep): void {
  if (!step.target) throw new Error("Projection step lacks a target; re-plan the install.");
  const existing = lstatSync(step.path, { throwIfNoEntry: false });
  const observed = existing?.isSymbolicLink() ? readLinkTarget(step.path) ?? null : null;
  if (step.expectedLinkTarget !== undefined) {
    if (existing?.isSymbolicLink()) {
      if (observed !== step.expectedLinkTarget) throw new Error("Projection link changed after planning; preserving it.");
    } else if (step.expectedLinkTarget !== null) {
      throw new Error("Projection link disappeared after planning; preserving the path.");
    }
  }
  if (existing && !existing.isSymbolicLink()) {
    if (!step.replacesRealDir) throw new Error("A real path occupies the projection target; adopt it through the reconciler first.");
    if (!existing.isDirectory()) throw new Error("Projection path is occupied by a file; review and remove it by hand.");
  }
  const targetStat = statSync(step.target, { throwIfNoEntry: false });
  if (!targetStat?.isDirectory()) throw new Error("Projection target is not a readable directory; preserving the path.");
  if (step.replacesRealDir) {
    mkdirSync(dirname(step.replacesRealDir.backupDir), { recursive: true });
    // Never follow links while backing up: the copy must be the bytes being retired.
    cpSync(step.replacesRealDir.path, step.replacesRealDir.backupDir, { recursive: true, dereference: false, errorOnExist: false, force: true });
  }
  mkdirSync(dirname(step.path), { recursive: true });
  const tmp = `${step.path}.serai-projection-${randomBytes(4).toString("hex")}`;
  symlinkSync(step.target, tmp);
  try {
    if (step.replacesRealDir) rmSync(step.replacesRealDir.path, { recursive: true, force: true });
    renameSync(tmp, step.path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Remove `dir` and its now-empty ancestors, stopping at the first non-empty or unremovable one. */
function pruneEmptyDirsUpward(dir: string): void {
  let current = dir;
  for (let depth = 0; depth < 8; depth++) {
    try {
      rmdirSync(current);
    } catch {
      return;
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export function summarizeOnboardPlan(plan: OnboardPlan): {
  surface: OnboardSurface;
  willWrite: number;
  willSkip: number;
  willRemove: number;
  willLink: number;
  conflicts: number;
  files: { action: OnboardStepAction; path: string; reason: string }[];
  snippets: OnboardSnippet[];
  nextSteps: string[];
  bugWatch: string[];
} {
  let willWrite = 0;
  let willSkip = 0;
  let willRemove = 0;
  let willLink = 0;
  let conflicts = 0;
  for (const step of plan.steps) {
    if (step.action === "write") willWrite++;
    else if (step.action === "skip-unchanged") willSkip++;
    else if (step.action === "remove") willRemove++;
    else if (step.action === "symlink") willLink++;
    else conflicts++;
  }
  return {
    surface: plan.surface,
    willWrite,
    willSkip,
    willRemove,
    willLink,
    conflicts,
    files: plan.steps.map((step) => ({ action: step.action, path: step.path, reason: step.reason })),
    snippets: plan.snippets,
    nextSteps: plan.nextSteps,
    bugWatch: plan.bugWatch
  };
}
