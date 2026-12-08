import { hermesHomeDir, type FlowlyPathOptions, type HermesPathOptions } from "./skill-roots.js";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { harnessUpdateCommand } from "./connect-state.js";
import { ensureClaudeSettings, ensureCodexConfig, ensureHermesConfig } from "./connect-config.js";
import { applyConnectMemoryBlocks, isProjectMemoryTarget } from "./memory-blocks.js";
import { ensureClaudeMcpServer, ensureFlowlyMcpServer } from "./wire.js";
import { applyOnboardPlan, flowlyHomeDir, planSkillLayoutRemoval, readSkillLayout, resolveSkillWriteTarget, skillsRootForSurface, type OnboardSurface, type SkillProjectionContext } from "./onboard.js";
import {
  canonicalSkillRoots,
  hostSkillRoots,
  listProjectedSlugs,
  probeSkillProjection,
  projectionDedupeKey,
  type SurfaceProjectionProbe
} from "./skill-projection.js";
import { stampInstalledSkill } from "./skill-install-provenance.js";
import { readAgentConfig } from "./agent-config.js";
import {
  buildCanonicalSet,
  collectCrossSurfaceSkillForks,
  diffSurface,
  reconcileRecords,
  SKILL_SURFACES,
  type ArtifactDiff,
  type CrossSurfaceFork
} from "./harness-manifest.js";
import {
  backupRunId,
  isAutoHealable,
  loadInstalled,
  projectionProbeFor,
  withProjectionProbes,
  writeBackup,
  writeInstalled,
  type ArtifactStatus,
  type InstalledHarness
} from "./harness-state.js";

/**
 * The reconcile engine: bring a home's installed harness up to canonical, safely.
 * Shared by `hub update` (explicit) and the SessionStart auto-update path.
 *
 * Safety rules, in order:
 *  - Only `stale`/`missing` artifacts are healed by default. `locally-modified`
 *    and `unmanaged` are skipped unless `includeLocalModified` (always backed up).
 *  - A same-slug cross-surface byte fork is REPORTED (`crossSurfaceForks`), never blocking:
 *    each copy reconciles under its own classification, so one forked surface can no longer
 *    wedge the healthy copies of that artifact (SKR-33).
 *  - Every overwrite is backed up first (re-read the bytes immediately before
 *    backup+write, so the backup reflects exactly what is replaced — TOCTOU-safe).
 *  - SessionStart auto-update never rewrites Claude Code's hot `.claude.json`
 *    MCP entry and never creates brand-new memory files for an arbitrary cwd.
 *    Explicit `hub update` may refresh those artifacts with backups, which keeps
 *    startup conservative while preserving one-command repair.
 *    (Codex MCP lives in `config.toml` and self-heals via the installer.)
 *  - After writing, the `~/.serai/harness.json` records are re-stamped from a
 *    fresh diff (self-healing).
 */

export interface ReconcileOptions extends FlowlyPathOptions {
  homeDir: string;
  /** Canonical source root (defaultRepoRoot or --repoRoot). */
  repoRoot: string;
  /** Project root for memory-block targets (the session cwd). */
  projectRoot: string;
  surfaces: OnboardSurface[];
  /**
   * True on the SessionStart auto-update path, false for explicit `hub update`.
   * Auto mode stays conservative for hot session state and cwd-local memory files.
   */
  auto: boolean;
  includeLocalModified?: boolean;
  backup?: boolean;
  /** Deterministic clock/rng for tests; the CLI passes Date.now()/a random suffix. */
  nowMs: number;
  rand: string;
  hubUrl?: string;
  /** When true, classify + record only — never write (the `--dry-run` plan). */
  dryRun?: boolean;
  /**
   * When true (fleet lanes, detached worktrees), repo-local memory docs are never
   * written — neither created nor block-rewritten — so a lane worktree another
   * agent owns stays byte-clean. Home-scoped memory (~/.claude/CLAUDE.md,
   * ~/.hermes/SOUL.md) still heals. Compute with `shouldSuppressRepoDocWrites`.
   */
  suppressRepoDocWrites?: boolean;
  /** False when update runs outside a repo-local Serai binding. */
  projectConnected?: boolean;
  /**
   * Host versions (`claude --version`, `codex --version`) when the caller has them.
   *
   * Injected, never spawned from here: a version probe costs a subprocess and the hot
   * SessionStart path must not pay for one. Supplying a version arms the S8 staleness gate
   * — a value that differs from the one recorded with the last probe marks that surface's
   * projection verdict unknown until it is re-probed.
   */
  hostVersions?: Partial<Record<OnboardSurface, string>>;
}

/**
 * Skip reason for lane-suppressed repo-doc writes. Exported so the SessionStart
 * nudge can filter these skips out of its "Needs you: … — run `hub update`" line;
 * otherwise every lane session would be told to run an update that (correctly)
 * refuses to write the same docs again.
 */
export const REPO_DOC_WRITE_SUPPRESSED_REASON =
  "repo-local doc write suppressed in a fleet-lane/detached-worktree context; run `hub update` from the primary checkout";

/**
 * `hub update` inside a fleet lane or a detached git worktree must not plant or
 * rewrite repo-local docs (CLAUDE.md/AGENTS.md/agent.md/.cursor rules): those
 * writes dirty a worktree whose byte-cleanliness belongs to the lane (four lanes
 * fouled with untracked `*.serai-created` artifacts, 2026-07-11 — one of them a
 * read-only reviewer lane). Lane context is detected from the fleet spawner's env
 * markers (`buildLaneEnv` in fleet-supervisor.ts) or from `.git` being a FILE
 * (a worktree's gitdir pointer; a primary checkout's `.git` is a directory).
 */
export function shouldSuppressRepoDocWrites(projectRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.SERAI_TASK_ID || env.SERAI_FLEET_MANIFEST || env.SERAI_LANE_ROLE) return true;
  try {
    return statSync(join(projectRoot, ".git")).isFile();
  } catch {
    return false;
  }
}

function isRepoLocalPath(projectRoot: string, path: string): boolean {
  const rel = relative(resolve(projectRoot), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export interface ReconcileResult {
  changed: boolean;
  outcome: ReconcileOutcome;
  release: string;
  bundleVersion: string;
  installedBundleVersion?: string;
  healed: { id: string; class: string; status: ArtifactStatus }[];
  skipped: { id: string; status: ArtifactStatus; reason: string }[];
  surfaceResults: ReconcileSurfaceResult[];
  /**
   * Same-slug skill copies that do not agree byte-for-byte across installed surfaces.
   * Informational only — every copy was still reconciled under its own status.
   */
  crossSurfaceForks: CrossSurfaceFork[];
  backupDir?: string;
  restartRequired: boolean;
  /** No harness or manifest write was applied during this run. Inspect `skipped` for unresolved drift. */
  noop: boolean;
}

export type ReconcileOutcome = "applied" | "partial" | "noop" | "failed";
export type ReconcileSurfaceStep = "skills" | "hooks" | "mcp" | "runtime" | "memory" | "verify" | "manifest";

export interface ReconcileSurfaceError {
  surface: OnboardSurface;
  step: ReconcileSurfaceStep;
  message: string;
}

export interface ReconcileSurfaceResult {
  surface: OnboardSurface;
  status: "applied" | "failed" | "noop";
  steps: readonly ReconcileSurfaceStep[];
  error?: ReconcileSurfaceError;
}

export function deriveReconcileOutcome(
  surfaceResults: readonly ReconcileSurfaceResult[],
  changed: boolean,
  protectedDriftSkipped = false
): ReconcileOutcome {
  const failed = surfaceResults.some((result) => result.status === "failed");
  if (failed) return changed || surfaceResults.some((result) => result.status === "applied") ? "partial" : "failed";
  // Protected drift left on disk means the harness was NOT fully reconciled, whether or not
  // some other artifact happened to be safe to write. Gating this on `changed` made the
  // nothing-applied variant of the same state report `noop` + exit 0 while the
  // applied-something variant reported `partial` + exit 1 — a silent-success shape.
  if (protectedDriftSkipped) return "partial";
  return changed || surfaceResults.some((result) => result.status === "applied") ? "applied" : "noop";
}

function noopSurfaceResults(surfaces: OnboardSurface[]): ReconcileSurfaceResult[] {
  return [...new Set(surfaces)].map((surface) => ({ surface, status: "noop", steps: [] }));
}

function safeSurfaceError(surface: OnboardSurface, step: ReconcileSurfaceStep): ReconcileSurfaceError {
  return {
    surface,
    step,
    message: `${surface} ${step} apply failed; inspect \`hub doctor --surfaces ${surface}\` and resolve the reported local configuration or permission issue before retrying`
  };
}

/**
 * Install one hub-owned skill file. It is flushed before it replaces the installed copy because
 * a file cut short does not come back on its own: its bytes match neither the recorded hash nor
 * the canonical one, so the next reconcile reads it as a local edit and leaves it in place until
 * an operator forces the overwrite, and in the meantime an agent loads half a skill. The staging
 * name is unique per write and created exclusively, so two reconciles never write through each
 * other's staging file. A failed write or flush throws and leaves the installed copy as it was.
 *
 * Written out here rather than through `durable-file.ts`: this module is on the hub boot import
 * graph and that helper is not, so importing it would add a module to every invocation's boot.
 */
function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx");
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* the original failure is the one to report */ }
    }
    // A no-op after a successful rename; otherwise it removes only this write's own file.
    try { rmSync(tmp, { force: true }); } catch { /* never mask the original failure */ }
  }
}

function shouldHeal(status: ArtifactStatus, includeLocalModified: boolean): boolean {
  if (isAutoHealable(status)) return true;
  return includeLocalModified && (status === "locally-modified" || status === "unmanaged");
}

function manifestRecordNeedsRefresh(installed: InstalledHarness | undefined, diff: ArtifactDiff): boolean {
  if (diff.status !== "up-to-date") return false;
  const record = installed?.perSurface?.[diff.surface]?.[diff.id];
  return record?.installedHash !== diff.canonicalHash
    || record.class !== diff.class
    || record.ownership !== "hub";
}

function currentHermesEnforcement(homeDir: string, options: HermesPathOptions = {}): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(hermesHomeDir(homeDir, options), "serai.json"), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("enforcement" in parsed)) return undefined;
    const enforcement = parsed.enforcement;
    return enforcement === "binding" || enforcement === "advisory" ? enforcement : undefined;
  } catch {
    return undefined;
  }
}

/**
 * S8/N11: probe every surface's projections and return one verdict per surface, so the
 * reconcile pass that verifies projections is also the pass that RECORDS them. Without a
 * recorded probe the `recordedHostVersion` staleness gate can never fire, which is exactly
 * what review found: the probe existed and nothing persisted it.
 *
 * Filesystem-only and host-version-injected — no subprocess, no model turn. A surface with
 * no managed projection contributes nothing, so a home that has never been projected keeps
 * a byte-identical harness record.
 */
function probeSurfaceProjections(input: {
  homeDir: string;
  surfaces: readonly OnboardSurface[];
  canonicalRoots: readonly string[];
  installed: InstalledHarness | undefined;
  nowMs: number;
  hostVersions?: Partial<Record<OnboardSurface, string>>;
} & FlowlyPathOptions): SurfaceProjectionProbe[] {
  const now = new Date(input.nowMs).toISOString();
  const probes: SurfaceProjectionProbe[] = [];
  for (const surface of [...new Set(input.surfaces)]) {
    const skillsRoot = skillsRootForSurface(input.homeDir, surface, input);
    if (!skillsRoot) continue;
    const { projected } = listProjectedSlugs(skillsRoot, input.canonicalRoots, { homeDir: input.homeDir });
    if (projected.length === 0) continue;
    // Host roots once per surface: hermes' come from reading config.yaml.
    const hostRoots = hostSkillRoots(input.homeDir, surface, input);
    const recorded = projectionProbeFor(input.installed, surface);
    const surfaceProbes = projected.map((entry) => probeSkillProjection({
      homeDir: input.homeDir,
      surface,
      slug: entry.slug,
      canonicalRoots: input.canonicalRoots,
      now,
      projectionPath: entry.path,
      hostRoots,
      ...(input.hostVersions?.[surface] !== undefined ? { hostVersion: input.hostVersions[surface]! } : {}),
      ...(recorded?.hostVersion !== undefined ? { recordedHostVersion: recorded.hostVersion } : {})
    }));
    // Record the worst verdict for the surface: one ambiguous slug is enough to make the
    // surface's projection channel untrustworthy.
    probes.push(surfaceProbes.find((probe) => !probe.ok) ?? surfaceProbes[surfaceProbes.length - 1]!);
  }
  return probes;
}

/**
 * Do two probes carry the same VERDICT? `probedAt` is deliberately excluded: it changes on
 * every pass, and treating a fresh timestamp as a change would make every single reconcile
 * write the harness record — the no-op write flood that cost this project a Supabase burst.
 */
function sameProjectionVerdict(
  previous: SurfaceProjectionProbe | undefined,
  next: SurfaceProjectionProbe
): boolean {
  if (!previous) return false;
  return previous.ok === next.ok
    && previous.mode === next.mode
    && previous.slug === next.slug
    && previous.projectionResolves === next.projectionResolves
    && previous.realpathInsideCanonicalTree === next.realpathInsideCanonicalTree
    && previous.hostCandidateCount === next.hostCandidateCount
    && previous.hostVersion === next.hostVersion
    && previous.reason === next.reason
    && previous.hostVersionChanged === next.hostVersionChanged;
}

export function reconcileHarness(options: ReconcileOptions): ReconcileResult {
  const { homeDir, repoRoot, projectRoot, surfaces, nowMs, rand } = options;
  const includeLocalModified = options.includeLocalModified === true;
  const doBackup = options.backup !== false;

  const layout = readSkillLayout(homeDir);
  const canonical = buildCanonicalSet(repoRoot, layout);
  const installed = loadInstalled(homeDir);

  const comparisonBySurface: Record<string, ArtifactDiff[]> = {};
  for (const surface of [...new Set([...surfaces, ...SKILL_SURFACES])]) {
    comparisonBySurface[surface] = diffSurface(homeDir, projectRoot, surface, canonical, installed, options);
  }
  const plannedForks = collectCrossSurfaceSkillForks(comparisonBySurface);
  const diffsBySurface = Object.fromEntries(surfaces.map((surface) => [surface, comparisonBySurface[surface] ?? []]));
  const allDiffs = Object.values(diffsBySurface).flat();

  // A6/N14: a symlink whose realpath lands inside a canonical skills root is a Serai
  // PROJECTION — write through it to the one canonical file. Every other symlink stays
  // `unmanaged` and untouched, exactly as before. Canonical roots are the personal
  // `~/.agents/skills` plus the `.agents/skills` of any PRIMARY checkout in play (a
  // worktree's tree is a lane artifact and never canonical).
  const projection: SkillProjectionContext = {
    canonicalRoots: [...new Set([
      ...canonicalSkillRoots(homeDir, repoRoot),
      ...canonicalSkillRoots(homeDir, projectRoot)
    ])],
    homeDir
  };
  /** diff id → the realpath its write actually lands on (N14 dedupe key). */
  const canonicalWritePaths = new Map<string, string>();

  const plannedHealedDiffs: ArtifactDiff[] = [];
  const skipped: ReconcileResult["skipped"] = [];
  const layoutRemovals = surfaces.flatMap((surface) => {
    const root = skillsRootForSurface(homeDir, surface, options);
    return root ? planSkillLayoutRemoval(root, repoRoot, layout, projection).map((step) => ({ surface, step })) : [];
  });
  for (const { surface, step } of layoutRemovals) {
    if (step.action === "skip-exists") skipped.push({ id: `${surface}:skill-layout:${step.path}`, status: "locally-modified", reason: step.reason });
  }
  const projectConnected = options.projectConnected !== false;

  // Partition into actionable work.
  const skillWrites: ArtifactDiff[] = [];
  const hookSurfaces = new Set<OnboardSurface>();
  const mcpSurfaces = new Set<OnboardSurface>();
  // Repo-local memory targets suppressed by lane context. Threaded into
  // applyConnectMemoryBlocks: a surface can carry BOTH a home-scoped target that
  // must heal and a repo-local one that must not (claude-code global vs project),
  // so surface-level suppression alone would still create the repo file.
  const suppressedMemoryPaths: string[] = [];
  const runtimeSurfaces = new Set<OnboardSurface>();
  const actionableMemoryDiffs: ArtifactDiff[] = [];

  for (const diff of allDiffs) {
    const skillsRoot = diff.class === "skill" ? skillsRootForSurface(homeDir, diff.surface, options) : undefined;
    if (skillsRoot && (diff.status !== "up-to-date" || diff.needsProvenance)) {
      const guard = resolveSkillWriteTarget(diff.path, skillsRoot, projection);
      if (guard.blocked) {
        skipped.push({ id: diff.id, status: "unmanaged", reason: guard.reason ?? "skill path contains a symlink; preserve and review its target manually" });
        continue;
      }
      canonicalWritePaths.set(diff.id, guard.canonicalPath);
    }
    if (!projectConnected && diff.class === "memory" && isProjectMemoryTarget({ label: diff.label.replace(/^memory:/, "") })) {
      skipped.push({ id: diff.id, status: diff.status, reason: "repository is unbound; run `hub connect` before planting connected project memory" });
      continue;
    }
    if (diff.status === "up-to-date") {
      if (diff.class === "skill" && diff.needsProvenance) {
        skillWrites.push(diff);
        plannedHealedDiffs.push(diff);
      }
      // The winning entry already hashes canonical, but a redundant duplicate hook
      // entry may still linger beside it. Re-run the surface installer so
      // `mergeHookCommand` collapses the extras. (A duplicated hook that is also
      // stale/missing falls through to the normal heal path below; a locally-modified
      // winner is left alone so we never clobber a hand-edited same-needle entry.)
      if (diff.class === "hook" && diff.duplicated === true) {
        hookSurfaces.add(diff.surface);
        plannedHealedDiffs.push(diff);
      }
      continue;
    }
    if (!shouldHeal(diff.status, includeLocalModified)) {
      const adoptionCommand = harnessUpdateCommand(diff.surface, true);
      skipped.push({
        id: diff.id,
        status: diff.status,
        reason: diff.status === "locally-modified"
          ? `edited locally — review the local content, then run \`${adoptionCommand}\` to overwrite it (a backup is taken)`
          : `present but unprovable provenance — review the local content, then run \`${adoptionCommand}\` to adopt the canonical artifact (a backup is taken)`
      });
      continue;
    }
    if (diff.class === "mcp" && diff.surface === "claude-code") {
      if (options.auto) {
        skipped.push({ id: diff.id, status: diff.status, reason: "claude-code MCP entry is outdated; run `hub update` to refresh it (SessionStart will not rewrite .claude.json)" });
        continue;
      }
      mcpSurfaces.add(diff.surface);
    } else if (diff.class === "memory" && options.suppressRepoDocWrites === true && isRepoLocalPath(projectRoot, diff.path)) {
      suppressedMemoryPaths.push(diff.path);
      skipped.push({ id: diff.id, status: diff.status, reason: REPO_DOC_WRITE_SUPPRESSED_REASON });
      continue;
    } else if (diff.class === "memory" && diff.status === "missing" && options.auto) {
      skipped.push({ id: diff.id, status: diff.status, reason: "memory block is missing; run `hub update` to plant it (SessionStart will not create memory files for the current cwd)" });
      continue;
    } else {
      switch (diff.class) {
        case "skill": skillWrites.push(diff); break;
        case "hook": hookSurfaces.add(diff.surface); break;
        case "mcp":
          if (diff.surface === "hermes") runtimeSurfaces.add(diff.surface);
          else if (diff.surface === "flowly") mcpSurfaces.add(diff.surface);
          else hookSurfaces.add(diff.surface); // codex MCP self-heals via the hook/config installer
          break;
        case "memory": actionableMemoryDiffs.push(diff); break;
        case "runtime":
          if (diff.surface === "codex") hookSurfaces.add(diff.surface);
          else runtimeSurfaces.add(diff.surface);
          break;
      }
    }
    plannedHealedDiffs.push(diff);
  }

  const hasWork = layoutRemovals.some(({ step }) => step.action === "remove") || skillWrites.length > 0 || hookSurfaces.size > 0 || mcpSurfaces.size > 0 || runtimeSurfaces.size > 0 || actionableMemoryDiffs.length > 0;
  const protectedDriftSkipped = skipped.some(
    (item) => item.status === "unmanaged" || item.status === "locally-modified"
  );
  if (!hasWork) {
    const uniqueSurfaces = [...new Set(surfaces)];
    const manifestRecordRefreshSurfaces = new Set(
      uniqueSurfaces.filter((surface) => (diffsBySurface[surface] ?? []).some((diff) => manifestRecordNeedsRefresh(installed, diff)))
    );
    const manifestStale = installed?.bundleVersion !== canonical.bundleVersion;
    // A changed projection verdict is itself a reason to write the record: otherwise a pass
    // with no artifact work (the common case once a home is converged) would observe a
    // newly-ambiguous or newly-stale host and throw the observation away, leaving the
    // recorded probe — and therefore the host-version gate — permanently behind reality.
    const noWorkProbes = probeSurfaceProjections({
      homeDir, surfaces, flowlyHome: options.flowlyHome, hermesHome: options.hermesHome, canonicalRoots: projection.canonicalRoots, installed, nowMs,
      ...(options.hostVersions ? { hostVersions: options.hostVersions } : {})
    });
    const probesChanged = noWorkProbes.some((probe) => !sameProjectionVerdict(projectionProbeFor(installed, probe.surface), probe));
    const manifestNeedsWrite = manifestStale || manifestRecordRefreshSurfaces.size > 0 || probesChanged;
    const willWriteManifest = !options.dryRun && manifestNeedsWrite;
    const surfaceResults = uniqueSurfaces.map<ReconcileSurfaceResult>((surface) => ({
      surface,
      status: willWriteManifest && manifestRecordRefreshSurfaces.has(surface) ? "applied" : "noop",
      steps: willWriteManifest && manifestRecordRefreshSurfaces.has(surface) ? ["manifest"] : []
    }));
    if (willWriteManifest) {
      const nextRecords = reconcileRecords(
        installed,
        canonical.release,
        canonical.bundleVersion,
        options.hubUrl,
        new Date(nowMs).toISOString(),
        diffsBySurface
      );
      nextRecords.pendingRestart = installed?.pendingRestart === true;
      try {
        writeInstalled(homeDir, withProjectionProbes(nextRecords, noWorkProbes));
      } catch {
        for (const result of surfaceResults) {
          result.status = "failed";
          result.error = safeSurfaceError(result.surface, "manifest");
        }
        return {
          changed: false,
          outcome: deriveReconcileOutcome(surfaceResults, false),
          release: canonical.release,
          bundleVersion: canonical.bundleVersion,
          installedBundleVersion: installed?.bundleVersion,
          healed: [],
          skipped,
          surfaceResults,
          crossSurfaceForks: plannedForks,
          restartRequired: false,
          noop: false
        };
      }
      return {
        changed: true,
        outcome: deriveReconcileOutcome(surfaceResults, true, protectedDriftSkipped),
        release: canonical.release,
        bundleVersion: canonical.bundleVersion,
        installedBundleVersion: installed?.bundleVersion,
        healed: [],
        skipped,
        surfaceResults,
        crossSurfaceForks: plannedForks,
        restartRequired: false,
        noop: false
      };
    }
    return {
      changed: false,
      outcome: deriveReconcileOutcome(surfaceResults, false, protectedDriftSkipped),
      release: canonical.release,
      bundleVersion: canonical.bundleVersion,
      installedBundleVersion: installed?.bundleVersion,
      healed: [],
      skipped,
      surfaceResults,
      crossSurfaceForks: plannedForks,
      restartRequired: false,
      // Unresolved protected drift is never a no-op: the run ended with the harness still
      // out of sync and an explicit adoption decision outstanding.
      noop: !protectedDriftSkipped
    };
  }

  if (options.dryRun) {
    const surfaceResults = noopSurfaceResults(surfaces);
    return {
      changed: false,
      outcome: "noop",
      release: canonical.release,
      bundleVersion: canonical.bundleVersion,
      installedBundleVersion: installed?.bundleVersion,
      healed: plannedHealedDiffs.map((diff) => ({ id: diff.id, class: diff.class, status: diff.status })),
      skipped,
      surfaceResults,
      crossSurfaceForks: plannedForks,
      restartRequired: false,
      noop: false
    };
  }

  const runId = backupRunId(nowMs, rand);
  let backupDir: string | undefined;
  /**
   * The backup is the only copy of the bytes the caller is about to replace, so it is not
   * best-effort: a file that cannot be read or a backup that cannot be written throws, the
   * surface's apply loop below records that surface as failed, and the operator's file is left as
   * it was. `backup: false` (`--skipBackup`) is the explicit way to write without one.
   */
  const backupIfExists = (surface: string, label: string, path: string): void => {
    if (!doBackup || !existsSync(path)) return;
    writeBackup(homeDir, runId, surface, label, readFileSync(path, "utf8"));
    backupDir = `${homeDir}/.serai/backups/harness/${runId}`;
  };

  const surfaceResults: ReconcileSurfaceResult[] = [];
  const healedDiffs: ArtifactDiff[] = [];
  const healedIds = new Set<string>();
  /**
   * N14: canonical realpath → bytes already written this pass. Three surfaces projecting
   * one canonical file used to mean three backups and three provenance re-stamps of the
   * SAME file; now the first write wins and the projections cost zero writes, zero
   * backups, zero re-stamps. Declared outside the per-surface loop on purpose — the
   * duplicates are cross-surface by construction.
   */
  const canonicalWrites = new Map<string, string>();
  let appliedAny = false;
  const markHealed = (surface: OnboardSurface, classes: ArtifactDiff["class"][]): void => {
    for (const diff of plannedHealedDiffs) {
      if (diff.surface !== surface || !classes.includes(diff.class) || healedIds.has(diff.id)) continue;
      healedIds.add(diff.id);
      healedDiffs.push(diff);
    }
  };

  // Apply one surface at a time. A malformed or untrusted surface can no longer
  // abort later independent surfaces and leave the caller without an honest result.
  for (const surface of [...new Set(surfaces)]) {
    const surfaceSkillWrites = skillWrites.filter((diff) => diff.surface === surface);
    const surfaceRemovals = layoutRemovals.filter((entry) => entry.surface === surface && entry.step.action === "remove").map(({ step }) => step);
    const surfaceMemoryDiffs = actionableMemoryDiffs.filter((diff) => diff.surface === surface);
    const surfaceHasWork = surfaceSkillWrites.length > 0 || surfaceRemovals.length > 0
      || hookSurfaces.has(surface)
      || mcpSurfaces.has(surface)
      || runtimeSurfaces.has(surface)
      || surfaceMemoryDiffs.length > 0;
    if (!surfaceHasWork) {
      surfaceResults.push({ surface, status: "noop", steps: [] });
      continue;
    }

    const steps: ReconcileSurfaceStep[] = [];
    let step: ReconcileSurfaceStep = "skills";
    try {
      if (surfaceSkillWrites.length > 0 || surfaceRemovals.length > 0) {
        step = "skills";
        for (const diff of surfaceSkillWrites) {
          const skillsRoot = skillsRootForSurface(homeDir, surface, options)!;
          const guard = resolveSkillWriteTarget(diff.path, skillsRoot, projection);
          if (guard.blocked) throw new Error("Skill write path changed to a symlink after planning.");
          const plannedTarget = canonicalWritePaths.get(diff.id);
          if (plannedTarget !== undefined && plannedTarget !== guard.canonicalPath) {
            throw new Error("Skill write path changed to a symlink after planning.");
          }
          const target = guard.canonicalPath;
          const bytes = diff.canonicalBytes === undefined
            ? undefined
            : diff.skillEntrypoint
              ? stampInstalledSkill(diff.canonicalBytes, { origin: "shipped-bundle", now: new Date(nowMs).toISOString(), bundleVersion: diff.canonicalHash })
              : diff.canonicalBytes;
          const dedupeKey = projectionDedupeKey(target);
          const already = canonicalWrites.get(dedupeKey);
          if (already !== undefined) {
            // Another surface's projection of the same canonical file was already written
            // this pass. Re-writing it would take a second backup and a second stamp of
            // bytes that are already correct.
            if (already !== bytes) {
              skipped.push({
                id: diff.id,
                status: "unmanaged",
                reason: `projection target ${target} was already written from another surface with different bytes this pass; review the cross-surface fork`
              });
            }
            continue;
          }
          backupIfExists(diff.surface, diff.label, target);
          if (bytes !== undefined) {
            atomicWrite(target, bytes);
            canonicalWrites.set(dedupeKey, bytes);
          }
          appliedAny = true;
        }
        const removed = applyOnboardPlan({ surface, homeDir, steps: surfaceRemovals, snippets: [], nextSteps: [], bugWatch: [] });
        if (removed.removed.length > 0) appliedAny = true;
        if (surfaceSkillWrites.length > 0 || removed.removed.length > 0) steps.push(step);
        if (removed.errors.length > 0) throw new Error("Skill layout migration could not safely remove every legacy file.");
        markHealed(surface, ["skill"]);
      }

      if (hookSurfaces.has(surface) && (surface === "claude-code" || surface === "codex")) {
        step = "hooks";
        if (surface === "claude-code") {
          backupIfExists(surface, "settings.json", `${homeDir}/.claude/settings.json`);
          ensureClaudeSettings(homeDir);
        } else {
          backupIfExists(surface, "config.toml", `${homeDir}/.codex/config.toml`);
          backupIfExists(surface, "hooks.json", `${homeDir}/.codex/hooks.json`);
          ensureCodexConfig(homeDir);
        }
        // Recording is gated on the SAME condition as the write above: a surface with no
        // installer must never mint an "applied" step it did not perform. Claude's MCP is
        // applied separately below, so a later MCP failure must not leave that drift marked
        // healed merely because the hook installer succeeded.
        steps.push(step);
        markHealed(surface, surface === "codex" ? ["hook", "mcp", "runtime"] : ["hook"]);
        appliedAny = true;
      }

      if (mcpSurfaces.has(surface) && (surface === "claude-code" || surface === "flowly")) {
        step = "mcp";
        if (surface === "claude-code") {
          backupIfExists(surface, "mcp:serai", `${homeDir}/.claude.json`);
          ensureClaudeMcpServer(homeDir, { force: true });
        } else {
          backupIfExists(surface, "mcp:serai", join(options.flowlyHome ?? flowlyHomeDir(homeDir), "config.json"));
          ensureFlowlyMcpServer(homeDir, { force: true, flowlyHome: options.flowlyHome, hermesHome: options.hermesHome });
        }
        steps.push(step);
        markHealed(surface, ["mcp"]);
        appliedAny = true;
      }

      if (runtimeSurfaces.has(surface) && surface === "hermes") {
        step = "runtime";
        backupIfExists(surface, "runtime:serai", join(hermesHomeDir(homeDir, options), "serai.json"));
        backupIfExists(surface, "config.yaml", join(hermesHomeDir(homeDir, options), "config.yaml"));
        ensureHermesConfig(homeDir, {
          actorId: readAgentConfig(homeDir, "hermes")?.agentId,
          enforcement: currentHermesEnforcement(homeDir, options)
        }, {
          repoRoot,
          hermesBackupRunId: runId,
          backupHermesPlugin: doBackup,
          hermesHome: options.hermesHome
        });
        steps.push(step);
        markHealed(surface, ["runtime", "mcp"]);
        appliedAny = true;
      }

      if (surfaceMemoryDiffs.length > 0) {
        step = "memory";
        for (const diff of surfaceMemoryDiffs) {
          // The per-diff label prevents global/project backups from colliding.
          backupIfExists(diff.surface, diff.label, diff.path);
        }
        applyConnectMemoryBlocks(homeDir, projectRoot, [surface], repoRoot, {
          skipPaths: suppressedMemoryPaths,
          includeProjectTargets: projectConnected,
          hermesHome: options.hermesHome
        });
        steps.push(step);
        markHealed(surface, ["memory"]);
        appliedAny = true;
      }
      surfaceResults.push({ surface, status: steps.length > 0 ? "applied" : "noop", steps });
    } catch {
      surfaceResults.push({ surface, status: "failed", steps, error: safeSurfaceError(surface, step) });
    }
  }

  // Re-diff after writes and re-stamp records (self-healing).
  const freshBySurface: Record<string, ArtifactDiff[]> = {};
  for (const surface of [...new Set(surfaces)]) {
    try {
      freshBySurface[surface] = diffSurface(homeDir, projectRoot, surface, canonical, installed, options);
    } catch {
      freshBySurface[surface] = diffsBySurface[surface] ?? [];
      const result = surfaceResults.find((entry) => entry.surface === surface);
      if (result && result.status !== "failed") {
        result.status = "failed";
        result.error = safeSurfaceError(surface, "verify");
      }
    }
  }
  const freshComparisonBySurface: Record<string, ArtifactDiff[]> = { ...freshBySurface };
  for (const surface of SKILL_SURFACES) {
    freshComparisonBySurface[surface] ??= diffSurface(homeDir, projectRoot, surface, canonical, installed, options);
  }
  const crossSurfaceForks = collectCrossSurfaceSkillForks(freshComparisonBySurface);
  for (const surface of surfaces) freshBySurface[surface] = freshComparisonBySurface[surface] ?? [];
  const nextRecords = reconcileRecords(
    installed,
    canonical.release,
    canonical.bundleVersion,
    options.hubUrl,
    new Date(nowMs).toISOString(),
    freshBySurface
  );
  nextRecords.pendingRestart = appliedAny || installed?.pendingRestart === true;
  try {
    writeInstalled(homeDir, withProjectionProbes(nextRecords, probeSurfaceProjections({
      homeDir, surfaces, flowlyHome: options.flowlyHome, hermesHome: options.hermesHome, canonicalRoots: projection.canonicalRoots, installed, nowMs,
      ...(options.hostVersions ? { hostVersions: options.hostVersions } : {})
    })));
  } catch {
    for (const result of surfaceResults) {
      if (result.status !== "applied") continue;
      result.status = "failed";
      result.error = safeSurfaceError(result.surface, "manifest");
    }
  }

  const changed = appliedAny;

  return {
    changed,
    outcome: deriveReconcileOutcome(surfaceResults, changed, protectedDriftSkipped),
    release: canonical.release,
    bundleVersion: canonical.bundleVersion,
    installedBundleVersion: installed?.bundleVersion,
    healed: healedDiffs.map((diff) => ({ id: diff.id, class: diff.class, status: diff.status })),
    skipped,
    surfaceResults,
    crossSurfaceForks,
    backupDir,
    restartRequired: appliedAny,
    noop: !appliedAny && surfaceResults.every((result) => result.status === "noop") && !protectedDriftSkipped
  };
}

/**
 * Stamp a baseline record from the current disk state WITHOUT overwriting any
 * file — used by `hub connect` so `update`/`doctor` have a provenance baseline on
 * the next run (a fresh-connected home reads as up-to-date and gets stamped).
 */
export function stampBaseline(input: {
  homeDir: string;
  repoRoot: string;
  projectRoot: string;
  surfaces: OnboardSurface[];
  nowMs: number;
  hubUrl?: string;
} & FlowlyPathOptions): void {
  const canonical = buildCanonicalSet(input.repoRoot, readSkillLayout(input.homeDir));
  const installed = loadInstalled(input.homeDir);
  const bySurface: Record<string, ArtifactDiff[]> = {};
  for (const surface of input.surfaces) {
    bySurface[surface] = diffSurface(input.homeDir, input.projectRoot, surface, canonical, installed, input);
  }
  const records = reconcileRecords(installed, canonical.release, canonical.bundleVersion, input.hubUrl, new Date(input.nowMs).toISOString(), bySurface);
  // connect is non-destructive: a baseline stamp does not request a restart.
  records.pendingRestart = installed?.pendingRestart;
  // Deliberately unguarded, unlike the two reconcile writes above: those degrade a surface to
  // `failed: <surface>/manifest` in a report this function does not produce. An unsafe
  // `~/.serai` (symlinked/multi-link manifest, foreign owner) must not be written through, and
  // the sole production caller — `hub connect`, index.ts:5582-5591 — already treats the whole
  // stamp as best-effort inside its own try/catch, so the throw is contained there.
  writeInstalled(input.homeDir, records);
}
