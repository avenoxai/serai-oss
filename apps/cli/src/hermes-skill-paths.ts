import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Machine-global, Hub-owned Hermes skill materialization root.
 *
 * This directory is registered through Hermes `skills.external_dirs`; locally
 * learned mutable skills remain under `~/.hermes/skills`. Project-scoped Hub
 * skills are deliberately never written here.
 */
export function hermesHubSkillsRoot(homeDir: string): string {
  return join(homeDir, ".serai", "materialized", "hermes", "skills");
}

/** Directory Hermes discovers a Hub-materialized skill under: one directory per slug. */
export function hermesHubSkillDir(homeDir: string, slug: string): string {
  return join(hermesHubSkillsRoot(homeDir), slug);
}

/** The SKILL.md Hermes's `_find_skill` resolves for a Hub-materialized slug. */
export function hermesHubSkillFile(homeDir: string, slug: string): string {
  return join(hermesHubSkillDir(homeDir, slug), "SKILL.md");
}

/**
 * Refuse any materialization path that leaves the Hub-owned root, or that would traverse or
 * overwrite a symlink.
 *
 * `sync-skills.ts` keeps a module-private twin of this predicate (`assertHubMaterializationPath`)
 * for the global pull. Both exist because the check must run in the module that OWNS the write:
 * the drain plants bytes a native host will load as instructions, so a symlinked
 * `~/.serai/materialized` (or a symlinked slug directory) must fail closed rather than let a
 * write escape into an unrelated tree. Keep the two in lockstep.
 */
export function assertHermesHubMaterializationPath(homeDir: string, target?: string): void {
  const home = resolve(homeDir);
  const root = resolve(hermesHubSkillsRoot(homeDir));
  const homeRelative = relative(home, root);
  if (!homeRelative || homeRelative === ".." || homeRelative.startsWith(`..${sep}`) || isAbsolute(homeRelative)) {
    throw new Error(`Hermes Hub materialization root must be a child of the configured home: ${root}`);
  }
  const resolved = target ? resolve(target) : root;
  const rootRelative = relative(root, resolved);
  if (rootRelative === ".." || rootRelative.startsWith(`..${sep}`) || isAbsolute(rootRelative)) {
    throw new Error(`Hermes Hub materialization path escapes its owned root: ${resolved}`);
  }
  let cursor = home;
  const parent = target ? dirname(resolved) : root;
  for (const segment of relative(home, parent).split(sep).filter(Boolean)) {
    cursor = join(cursor, segment);
    let stats;
    try {
      stats = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`Hermes Hub materialization refuses symlink path component: ${cursor}`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`Hermes Hub materialization expected a directory path component: ${cursor}`);
    }
  }
  if (!target) return;
  let stats;
  try {
    stats = lstatSync(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`Hermes Hub materialization refuses symlink target: ${resolved}`);
  }
  if (!stats.isFile()) {
    throw new Error(`Hermes Hub materialization expected a regular file target: ${resolved}`);
  }
}
