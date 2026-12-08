import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DEFAULT_SKILL_LAYOUT, isSkillLayout, type SkillLayout } from "@serai/core/hook";
import type { OnboardSurface } from "./onboard.js";

/**
 * Where each surface's skills live on disk, and which install layout this machine uses — the
 * pure path half of `onboard.ts`, split out so the installed-skill probe that runs on every
 * prompt (`installed-skill-paths.ts`) can resolve a pointer without loading the installer, the
 * connect/wire subsystem or the `@serai/core` barrel. `onboard.ts` re-exports every symbol here,
 * so its callers are unchanged. Keep this module dependency-light: node built-ins and
 * `@serai/core/hook` only (`hook-import-graph.test.ts` pins that).
 */

const FLOWLY_PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * Deliberate host selections, captured by a host entry point ({@link hostFlowlyPathOptions}).
 * The name predates the Hermes selection; both ride the same options bag so every API that
 * already threads the Flowly root threads the Hermes one too.
 */
export interface FlowlyPathOptions {
  flowlyHome?: string;
  /**
   * The host's `HERMES_HOME` as selected (trimmed, NOT yet validated). Only
   * {@link hermesHomeDir} may turn it into a path — it validates on every use, so an invalid
   * selection fails closed exactly where a Hermes path is needed and nowhere else.
   */
  hermesHome?: string;
}
export type HostPathOptions = FlowlyPathOptions;
export type HermesPathOptions = Pick<FlowlyPathOptions, "hermesHome">;

/** Host overrides apply only when the caller did not supply a filesystem boundary. */
export function hostFlowlyPathOptions(explicitHomeDir?: unknown, env: NodeJS.ProcessEnv = process.env): FlowlyPathOptions {
  if (explicitHomeDir) return {};
  const flowly = env.FLOWLY_HOME?.trim();
  const hermes = env.HERMES_HOME?.trim();
  return {
    ...(flowly ? { flowlyHome: resolve(flowly) } : {}),
    ...(hermes ? { hermesHome: hermes } : {})
  };
}

const HERMES_DEFAULT_DIR = ".hermes";

/**
 * Validate a `HERMES_HOME` selection. Fail closed: a value Serai cannot honour exactly is an
 * error, never a silent fallback to `~/.hermes` (that fallback is what left the plugin dormant
 * beside a custom home) and never a write somewhere the user did not name.
 */
export function validateHermesHomeSelection(value: string): string {
  const hint = "Set HERMES_HOME to the absolute path of the Hermes home, unset it to use ~/.hermes, or pass --homeDir.";
  if (value.includes("\0")) throw new Error(`Invalid HERMES_HOME: the value contains a NUL byte. ${hint}`);
  if (!isAbsolute(value)) {
    throw new Error(`Invalid HERMES_HOME "${value}": it must be an absolute path (relative paths and "~" are not expanded). ${hint}`);
  }
  if (value.split(/[\\/]+/).includes("..")) {
    throw new Error(`Invalid HERMES_HOME "${value}": it must not contain ".." path traversal. ${hint}`);
  }
  return resolve(value);
}

/**
 * THE Hermes home. Every Hermes path in the CLI is built from this function — no other module
 * may join the default directory name itself (`hermes-home.test.ts` scans for
 * it). A caller-supplied `homeDir` is a filesystem boundary (fixture, lane, staged home), so
 * ambient process state is never read here: the host's `HERMES_HOME` reaches this function only
 * as `options.hermesHome`, captured by an entry point that had no explicit `--homeDir`.
 */
export function hermesHomeDir(homeDir: string, options: HermesPathOptions = {}): string {
  return options.hermesHome ? validateHermesHomeSelection(options.hermesHome) : join(homeDir, HERMES_DEFAULT_DIR);
}

/**
 * Pure precedence rule (D56): explicit `--homeDir` > `HERMES_HOME` > `<os home>/.hermes`.
 * An empty or whitespace-only `HERMES_HOME` counts as unset, matching the plugin's own
 * `resolve_hermes_home()`.
 */
export function resolveHermesHome(input: { explicitHomeDir?: string; env?: NodeJS.ProcessEnv; osHomeDir: string }): string {
  return hermesHomeDir(input.explicitHomeDir || input.osHomeDir, hostFlowlyPathOptions(input.explicitHomeDir, input.env ?? {}));
}

/**
 * Resolve Flowly's home beneath a caller-supplied filesystem boundary.
 *
 * Ambient process state is deliberately not the default: callers that accept a `homeDir`
 * are commonly operating on a fixture, lane, or another user's staged home and must not
 * escape it through the host's `FLOWLY_HOME`. A host entry point that intentionally supports
 * an explicitly selected Flowly installation can opt in by passing its environment.
 */
export function flowlyHomeDir(homeDir: string, env: NodeJS.ProcessEnv = {}): string {
  const explicitHome = env.FLOWLY_HOME?.trim();
  if (explicitHome) return resolve(explicitHome);
  const defaultHome = join(homeDir, ".flowly");
  try {
    const activeProfile = readFileSync(join(defaultHome, "active_profile"), "utf8").trim();
    if (activeProfile && activeProfile !== "default") {
      if (!FLOWLY_PROFILE_NAME.test(activeProfile)) {
        throw new Error(`Invalid Flowly active profile name "${activeProfile}"; refusing to write a different profile.`);
      }
      return join(defaultHome, "profiles", activeProfile);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return defaultHome;
}

export const SKILL_NAME = "serai-agent-bootstrap";

/**
 * Codex auto-discovers SKILL.md folders under the user-scope `~/.agents/skills`
 * root (and the repo `.agents/skills` cwd->root walk). The bootstrap skill installs
 * into this root so discovery is automatic — no `[[skills.config]]` registration
 * needed (dogfood-recon R13). Consumed by skillInstallDir(codex) and
 * detectOnboardSurfaces only — never by a doctor check (a startsWith on it would be
 * a constant-true tautology).
 */
export function codexUserSkillRoot(homeDir: string): string {
  return join(homeDir, ".agents", "skills");
}

/**
 * The directory the bootstrap skill is installed into for a given surface.
 * Single source of truth shared by the installer (planOnboard) and the
 * wiring inspector (hub doctor) so a "connected" home and a "doctor says
 * wired" home can never disagree about where the skill lives.
 * Returns undefined for surfaces that have no on-disk skill install (mcp).
 */
export function skillInstallDir(homeDir: string, surface: OnboardSurface, options: FlowlyPathOptions = {}): string | undefined {
  switch (surface) {
    case "claude-code":
      return join(homeDir, ".claude", "skills", SKILL_NAME);
    case "codex":
      // R13: install under ~/.agents/skills (Codex user-scope auto-discovery root)
      // so the skill loads with no [[skills.config]] registration.
      return join(codexUserSkillRoot(homeDir), SKILL_NAME);
    case "hermes":
      return join(hermesHomeDir(homeDir, options), "skills", SKILL_NAME);
    case "flowly":
      return join(options.flowlyHome ?? flowlyHomeDir(homeDir), "skills", SKILL_NAME);
    case "mcp":
      return undefined;
  }
}

/**
 * The per-surface skills root (`.agents/skills` | `.claude/skills` | `.hermes/skills` | `.flowly/skills`)
 * a NEW skill slug installs under — i.e. the parent of {@link skillInstallDir}.
 * P1.R1: `skill-install` writes to `join(skillsRootForSurface(homeDir, surface), slug)`,
 * the same directory `hub doctor`'s sub-skills-present check scans, so a forged-and-
 * installed skill is discoverable. Returns undefined for `mcp` (no on-disk install).
 */
export function skillsRootForSurface(homeDir: string, surface: OnboardSurface, options: FlowlyPathOptions = {}): string | undefined {
  const installDir = skillInstallDir(homeDir, surface, options);
  return installDir ? dirname(installDir) : undefined;
}

// ---------------------------------------------------------------------------
// SKR-9 / P1.5 — skill layout selection.
//
// The layout is a MACHINE-WIDE harness choice, not a per-surface one: the same repo checkout
// installs the same roster to every connected surface, and a home with `nested` claude-code and
// `flat` codex would make `hub doctor` unable to name one correct answer. It is persisted next
// to the durable agent record (`~/.serai/`) so `hub connect`, `hub update`, and `hub doctor`
// read one file instead of inferring the layout from whatever happens to be on disk.
// ---------------------------------------------------------------------------

const SKILL_LAYOUT_FILE = "skill-layout.json";

export function skillLayoutStatePath(homeDir: string): string {
  return join(homeDir, ".serai", SKILL_LAYOUT_FILE);
}

/**
 * The layout this machine installs under. Fail-soft: an absent, unreadable, malformed, or
 * unknown-valued state file resolves to `flat`, because a corrupt preference must never take a
 * connected home into a shape neither the installer nor the doctor can explain.
 */
export function readSkillLayout(homeDir: string): SkillLayout {
  let raw: string;
  try {
    raw = readFileSync(skillLayoutStatePath(homeDir), "utf8");
  } catch {
    return DEFAULT_SKILL_LAYOUT;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const layout = (parsed as { layout?: unknown } | null)?.layout;
    return isSkillLayout(layout) ? layout : DEFAULT_SKILL_LAYOUT;
  } catch {
    return DEFAULT_SKILL_LAYOUT;
  }
}
