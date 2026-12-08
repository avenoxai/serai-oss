import type { FlowlyPathOptions } from "./skill-roots.js";
import { existsSync, readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { nestedSubSkills, skillInstallRelativeDir, slugifySkillName, type ImportSurface } from "@serai/core/hook";
import { readSkillLayout, skillsRootForSurface } from "./skill-roots.js";

/**
 * The installed-skill probe: which skills are materialized on disk for a surface, and where
 * their SKILL.md entrypoints are. The installed lifecycle hook runs it on every UserPromptSubmit,
 * SessionStart, PostCompact and SubagentStart fire to turn a hinted skill into a pointer the
 * model can open (`resolveSkillHintLoadPath`).
 *
 * It used to live in `import-scan.ts`, which the hook loaded lazily — and which statically pulls
 * the whole `@serai/core` barrel and the onboard installer, so every prompt paid a second copy of
 * core on top of the slim hook bundle (C-OPT-prompt-hook-import-scan). This module reaches only
 * node built-ins, `@serai/core/hook` and `skill-roots.ts`; the hook imports it through a literal
 * `await import()`, so the hook bundle inlines it. `import-scan.ts` re-exports all three symbols.
 * Presence-only and lenient: never reads a skill body, and a missing or unreadable root yields
 * nothing. (An invalid Flowly `active_profile` name is still refused, as on every Flowly path; the
 * hook never probes the Flowly surface.)
 */

export function skillScanRootForSurface(homeDir: string, surface: ImportSurface, options: FlowlyPathOptions = {}): string | undefined {
  switch (surface) {
    case "claude-code":
    case "codex":
    case "hermes":
    case "flowly":
      return skillsRootForSurface(homeDir, surface, options);
    case "openclaw":
      return join(homeDir, ".openclaw", "workspace", "skills");
  }
}

/**
 * Materialized entrypoint paths for prewarm hints. Presence-only: no body reads or
 * recursive scans. Includes the manifest's bounded nested domains when selected.
 * A nested entry wins over a leftover flat copy of the same domain.
 */
export function listInstalledSkillPathsForSurface(homeDir: string, surface?: ImportSurface, options: FlowlyPathOptions = {}): Map<string, string> {
  const paths = new Map<string, string>();
  const surfaces: ImportSurface[] = surface ? [surface] : ["claude-code", "codex", "hermes", "flowly", "openclaw"];
  for (const item of surfaces) {
    const root = skillScanRootForSurface(homeDir, item, options);
    if (!root) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const skillPath = join(root, entry.name, "SKILL.md");
      if (existsSync(skillPath)) paths.set(slugifySkillName(entry.name), skillPath);
    }
    if (item !== "openclaw" && readSkillLayout(homeDir) === "nested") {
      for (const slug of nestedSubSkills()) {
        const skillPath = join(root, skillInstallRelativeDir(slug, "nested"), "SKILL.md");
        if (existsSync(skillPath)) paths.set(slug, skillPath);
      }
    }
  }
  return paths;
}

export function listInstalledSkillSlugsForSurface(homeDir: string, surface?: ImportSurface, options: FlowlyPathOptions = {}): Set<string> {
  return new Set(listInstalledSkillPathsForSurface(homeDir, surface, options).keys());
}
