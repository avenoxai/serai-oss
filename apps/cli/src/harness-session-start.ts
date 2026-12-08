import type { FlowlyPathOptions } from "./skill-roots.js";
// SessionStart-only augmentation: harness self-update nudge + hub-owned skill sync.
// Split out of the hook decision core (harness-hook-core.ts) because these pull the
// heavier self-update/skill-sync CLI modules (harness-reconcile, harness-manifest,
// sync-skills). They fire once per session on SessionStart, never on the per-tool-call
// hot path, so isolating them keeps the decision core's surface focused. Imported
// statically (the module path is fixed) by both harness-hook-core.ts and index.ts.
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentSurface, ImportSurface } from "@serai/core";
import {
  hermesSkillPendingRoot,
  isHermesSkillPendingFileName,
  MAX_PENDING_DIRECTORY_SCAN
} from "./hermes-skill-loop.js";
import { harnessUpdateCommand } from "./connect-state.js";
import { defaultRepoRoot, detectOnboardSurfaces, readSkillLayout, type OnboardSurface } from "./onboard.js";
import { buildCanonicalSet, diffSurface, renderCrossSurfaceForkLines, summarizeDrift, type CrossSurfaceFork } from "./harness-manifest.js";
import { loadInstalled, writeInstalled, type ArtifactStatus } from "./harness-state.js";
import {
  REPO_DOC_WRITE_SUPPRESSED_REASON,
  reconcileHarness,
  shouldSuppressRepoDocWrites,
  type ReconcileResult
} from "./harness-reconcile.js";
import { runHermesHubGlobalSkillPull, runSyncSkillsCommand } from "./sync-skills.js";

interface HarnessAttentionItem {
  id: string;
  status: ArtifactStatus;
  reason?: string;
}

/**
 * Preserve the safety distinction that reconcile made instead of prescribing a
 * default update for drift that default update is guaranteed to skip.
 *
 * Cross-surface forks are rendered from `forks`, not from `skipped`: a fork is informational,
 * every copy was reconciled under its own status, and each copy's line names the one command
 * that actually reconciles THAT copy (SKR-33 — the old wording told the operator to "review
 * manually" because no verb could reach a `diverged` artifact at all).
 */
export function renderHarnessAttention(
  surface: OnboardSurface,
  skipped: readonly HarnessAttentionItem[],
  inspectOnlyInLane = false,
  forks: readonly CrossSurfaceFork[] = []
): string {
  const adoption = skipped.filter((item) => item.status === "unmanaged" || item.status === "locally-modified");
  // The deprecated `diverged` status is never assigned, but `shouldHeal` would still refuse it, so
  // it must not fall into the bucket that prescribes the bare `hub update` verb.
  const repairable = skipped.filter(
    (item) => item.status !== "unmanaged" && item.status !== "locally-modified" && item.status !== "diverged"
  );
  const parts: string[] = [];
  if (repairable.length > 0) {
    parts.push(inspectOnlyInLane
      ? `Needs you: ${repairable.map((item) => item.id).join(", ")} — inspect with \`${harnessUpdateCommand(surface)} --dryRun\`; safe to defer in a lane.`
      : `Needs you: ${repairable.map((item) => item.id).join(", ")} — run \`${harnessUpdateCommand(surface)}\`.`);
  }
  if (adoption.length > 0) {
    parts.push(inspectOnlyInLane
      ? `Needs decision: ${adoption.map((item) => item.id).join(", ")} — inspect with \`${harnessUpdateCommand(surface, true)} --dryRun\`; safe to defer in a lane.`
      : `Needs decision: ${adoption.map((item) => item.id).join(", ")} — review the local content, then run `
        + `\`${harnessUpdateCommand(surface, true)}\` to replace it with the canonical artifact after a backup.`);
  }
  for (const line of renderCrossSurfaceForkLines(forks)) parts.push(`${line}.`);
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

function renderHarnessAppliedStepList(result: ReconcileResult): string[] {
  return result.surfaceResults.flatMap(({ surface, steps }) =>
    steps.map((step) => `${surface}/${step}`)
  );
}

function renderHarnessAppliedSteps(result: ReconcileResult): string {
  const applied = renderHarnessAppliedStepList(result);
  return applied.length > 0 ? ` Applied: ${applied.join(", ")}.` : "";
}

function renderHarnessFailedSurfaces(result: ReconcileResult): string[] {
  return result.surfaceResults
    .filter((entry) => entry.status === "failed")
    .map((entry) => entry.error ? `${entry.surface}/${entry.error.step}` : entry.surface);
}

function renderHarnessReconcileResult(
  result: ReconcileResult,
  fallbackSurface: OnboardSurface,
  attention: string
): string | undefined {
  const failedSurfaces = renderHarnessFailedSurfaces(result);
  if (result.outcome === "failed") {
    const failed = failedSurfaces.length > 0 ? failedSurfaces : [fallbackSurface];
    return `Serai harness auto-update failed for ${failed.join(", ")}. No harness changes were applied. `
      + `Run \`${harnessUpdateCommand(fallbackSurface)}\` to inspect and retry. Do not hand-edit config.${attention}`;
  }

  if (result.outcome === "partial") {
    const applied = renderHarnessAppliedSteps(result);
    const affectedSurfaces = failedSurfaces.length > 0
      ? [...new Set(result.surfaceResults.filter((entry) => entry.status === "failed").map((entry) => entry.surface))]
      : [fallbackSurface];
    const incomplete = failedSurfaces.length > 0
      ? ` Failed: ${failedSurfaces.join(", ")}.`
      : "";
    const restart = result.restartRequired
      ? " Already-loaded skills remain valid for this session; restart this client at a natural break to load the successfully refreshed skills/hooks/MCP."
      : "";
    const summary = result.changed ? "auto-update partially applied for" : "auto-update incomplete for";
    // The bare retry command is only honest when a surface actually FAILED. When the run is
    // partial purely because protected drift was skipped, plain `hub update` provably repeats the
    // same skip — `attention` already carries the exact command for each outstanding item.
    const retry = failedSurfaces.length > 0
      ? `Run \`${harnessUpdateCommand(fallbackSurface)}\` to inspect and retry. `
      : "";
    return `Serai harness ${summary} ${affectedSurfaces.join(", ")}.${applied}${incomplete}${restart} `
      + `${retry}Do not hand-edit config.${attention}`;
  }

  if (result.outcome === "applied") {
    const applied = renderHarnessAppliedSteps(result);
    if (!result.restartRequired) {
      return `Serai harness provenance metadata refreshed to ${result.release} (${result.bundleVersion.slice(0, 12)}).${applied}`;
    }
    return `Serai harness auto-updated to ${result.release} (${result.bundleVersion.slice(0, 12)}).${applied} `
      + "Already-loaded skills remain valid for this session; restart this client at a natural break to load the refreshed skills/hooks/MCP. "
      + "To silence future drift nudges, run `hub update --snooze 24h`. Do not hand-edit config."
      + attention;
  }

  // A genuinely current surface is quiet. Deferred drift still carries `attention`
  // even though no safe write ran (for example Claude's hot MCP config in auto mode).
  return attention ? `Serai harness:${attention}`.trim() : undefined;
}

export interface SkillsSyncSummary {
  pushed: number;
  pulled: number;
  conflicts: number;
  secretsExtracted: number;
  conflictSlugs: string[];
  skillsSyncDegraded?: string;
  /**
   * W1-C: the pull did not finish inside `SERAI_SKILL_SYNC_BUDGET_MS`, or that budget is `0`.
   * Fail-open — SessionStart returns anyway and the sync daemon's personal-tree watcher picks
   * the work up on its next cycle. `timeout` means work is still in flight; `disabled` means it
   * was never started.
   */
  deferred?: { reason: "timeout" | "disabled"; budgetMs: number };
}

/**
 * W1-C (DESIGN §12 N7). SessionStart's skill pull had no time budget at all: `session-start` and
 * `hook-start` are excluded from `READ_HYDRATION_BUDGET_CLI_COMMANDS`, so a slow hub could hold
 * the boot open for as long as the Supabase client allowed. 1.5s is the whole pull's ceiling, and
 * blowing it is not an error — it defers to the daemon.
 */
export const DEFAULT_SKILL_SYNC_BUDGET_MS = 1_500;

/** `SERAI_SKILL_SYNC_BUDGET_MS`: milliseconds, `0` disables the pull, garbage falls back to the default. */
export function skillSyncBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_SKILL_SYNC_BUDGET_MS?.trim();
  if (!raw) return DEFAULT_SKILL_SYNC_BUDGET_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SKILL_SYNC_BUDGET_MS;
  const floored = Math.floor(parsed);
  // Revise round 1 (review MINOR-4): `0` means "do not pull", and it has to mean that ONLY when the
  // operator actually wrote 0. A sub-millisecond value is "as tight as you can make it", not
  // "disabled" — flooring it to 0 silently turned a tight budget into an opt-out.
  return parsed > 0 && floored === 0 ? 1 : floored;
}

function deferredSkillsSyncSummary(reason: "timeout" | "disabled", budgetMs: number): SkillsSyncSummary {
  return { pushed: 0, pulled: 0, conflicts: 0, secretsExtracted: 0, conflictSlugs: [], deferred: { reason, budgetMs } };
}

/**
 * Run a session skill sync under the budget. NEVER blocks SessionStart past `budgetMs`.
 *
 * Revise round 1 (review MAJOR-4). The first cut bounded the RENDER only: it raced the pull against
 * the deadline and abandoned the loser, which is sound on the hook surface (`hub-hook.ts` force-exits,
 * so the abandoned work dies with the process) but not on `hub session-start --harness`, where
 * `index.ts` ends on `Hub.run(...).then(() => flush())` and a pending socket keeps the process alive
 * after the deferral was already printed. Two things bound it now:
 *
 * 1. **Cooperative cancellation at the phase boundary.** The hub-owned sync is a push followed by a
 *    pull; the runner receives an `AbortSignal` that is aborted the moment the budget lapses, and it
 *    refuses to START the next phase. A budget blown during the push therefore never spends a second
 *    round-trip, which is the half of the work this layer can actually cancel.
 * 2. **Nothing this helper creates outlives the budget.** The deadline timer is `unref`'d and cleared
 *    on settle, so the helper itself never holds the event loop open.
 *
 * RESIDUAL, stated rather than hidden: a single request already in flight inside the current phase
 * still has to settle. Releasing that needs the signal threaded into `runSyncSkillsCommand` and down
 * to the Supabase client — `sync-skills.ts` is outside this lane's OWNS, so it is recorded in the
 * report as "Out of scope, needed". In the meantime that request is bounded by
 * `SERAI_SESSION_START_SUPABASE_TIMEOUT_MS` (4,000 ms default), which `runtime-store.ts` already caps
 * for exactly these session-start commands — so the worst case is budget + transport cap, never
 * unbounded.
 */
export async function withSkillSyncBudget(
  run: (signal: AbortSignal) => Promise<SkillsSyncSummary>,
  budgetMs: number = skillSyncBudgetMs()
): Promise<SkillsSyncSummary> {
  if (budgetMs === 0) return deferredSkillsSyncSummary("disabled", 0);
  const controller = new AbortController();
  const pending = run(controller.signal);
  // Swallow a post-deadline rejection: after the race resolves nobody is left to observe it, and
  // an unhandled rejection would take the hook process down on a path that is explicitly fail-open.
  pending.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<SkillsSyncSummary>((resolve) => {
    timer = setTimeout(() => {
      // Abort FIRST, so a runner sitting at a phase boundary stops before the caller is released.
      controller.abort();
      resolve(deferredSkillsSyncSummary("timeout", budgetMs));
    }, budgetMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function skillSyncSurface(surface: AgentSurface): ImportSurface | undefined {
  return surface === "claude-code" || surface === "codex" || surface === "hermes" ||
    surface === "flowly" || surface === "openclaw"
    ? surface
    : undefined;
}

export async function runHermesSessionGlobalSkillPull(input: {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  homeDir: string;
  /** Test seam; production reads `SERAI_SKILL_SYNC_BUDGET_MS`. */
  budgetMs?: number;
}): Promise<SkillsSyncSummary> {
  return withSkillSyncBudget(
    (signal) => runHermesSessionGlobalSkillPullUnbudgeted(input, signal),
    input.budgetMs ?? skillSyncBudgetMs()
  );
}

async function runHermesSessionGlobalSkillPullUnbudgeted(input: {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  homeDir: string;
}, signal?: AbortSignal): Promise<SkillsSyncSummary> {
  if (signal?.aborted) return deferredSkillsSyncSummary("timeout", 0);
  try {
    const pull = await runHermesHubGlobalSkillPull({ ...input, apply: true });
    const applied = pull.mode === "apply" ? pull.applied : undefined;
    const writes = applied && "writes" in applied ? applied.writes ?? [] : [];
    const conflictSlugs = pull.plan.items.filter((item) => item.action === "conflict").map((item) => item.slug).sort();
    return {
      pushed: 0,
      pulled: writes.length,
      conflicts: conflictSlugs.length,
      secretsExtracted: 0,
      conflictSlugs
    };
  } catch (error) {
    return {
      pushed: 0,
      pulled: 0,
      conflicts: 0,
      secretsExtracted: 0,
      conflictSlugs: [],
      skillsSyncDegraded: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function runHubOwnedSessionSkillSync(input: FlowlyPathOptions & {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  surface: AgentSurface;
  homeDir: string;
  /** Test seam; production reads `SERAI_SKILL_SYNC_BUDGET_MS`. */
  budgetMs?: number;
}): Promise<SkillsSyncSummary> {
  return withSkillSyncBudget(
    (signal) => runHubOwnedSessionSkillSyncUnbudgeted(input, signal),
    input.budgetMs ?? skillSyncBudgetMs()
  );
}

async function runHubOwnedSessionSkillSyncUnbudgeted(input: FlowlyPathOptions & {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  surface: AgentSurface;
  homeDir: string;
}, signal?: AbortSignal): Promise<SkillsSyncSummary> {
  const surface = skillSyncSurface(input.surface);
  if (!surface) {
    return { pushed: 0, pulled: 0, conflicts: 0, secretsExtracted: 0, conflictSlugs: [], skillsSyncDegraded: `unsupported skill sync surface ${input.surface}` };
  }
  try {
    const push = await runSyncSkillsCommand({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      homeDir: input.homeDir,
      flowlyHome: input.flowlyHome, hermesHome: input.hermesHome,
      surface,
      apply: true,
      extractSecrets: true,
      acceptLocalContributions: "self-originated"
    });
    // MAJOR-4: the one cancellation point this layer owns. The budget lapsed during the push, so do
    // not spend a second round-trip on the pull — the caller has already been released with the
    // deferral and the daemon's watcher will reconcile the same tree.
    if (signal?.aborted) return deferredSkillsSyncSummary("timeout", 0);
    const pull = surface === "hermes"
      ? await runHermesHubGlobalSkillPull({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        homeDir: input.homeDir,
        apply: true
      })
      : await runSyncSkillsCommand({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        homeDir: input.homeDir,
        flowlyHome: input.flowlyHome, hermesHome: input.hermesHome,
        surface,
        pull: true,
        apply: true
      });
    const pushApplied = push.mode === "apply" && !("direction" in push) ? push.applied : undefined;
    const pullApplied = pull.mode === "apply" && "direction" in pull && pull.direction === "pull" ? pull.applied : undefined;
    const pushConflicts = push.plan.items.filter((item) => item.action === "conflict").map((item) => item.slug);
    const pullConflicts = pull.plan.items.filter((item) => item.action === "conflict").map((item) => item.slug);
    const conflictSlugs = [...new Set([...pushConflicts, ...pullConflicts])].sort();
    return {
      pushed: (pushApplied?.imports.length ?? 0) + (pushApplied?.acceptedContributions.length ?? 0),
      pulled: pullApplied?.writes.length ?? 0,
      conflicts: conflictSlugs.length,
      secretsExtracted: pushApplied?.secretExtractions.reduce((sum, item) => sum + item.extracted.length, 0) ?? 0,
      conflictSlugs
    };
  } catch (error) {
    return {
      pushed: 0,
      pulled: 0,
      conflicts: 0,
      secretsExtracted: 0,
      conflictSlugs: [],
      skillsSyncDegraded: error instanceof Error ? error.message : String(error)
    };
  }
}

export function renderSkillsSyncSummary(summary: SkillsSyncSummary): string {
  if (summary.deferred) {
    return `skills sync: deferred (budget ${summary.deferred.budgetMs}ms, ${summary.deferred.reason})`
      + " — the sync daemon reconciles the personal tree on its next cycle";
  }
  if (summary.skillsSyncDegraded) {
    return `skillsSyncDegraded: ${summary.skillsSyncDegraded}`;
  }
  const conflictSuffix = summary.conflictSlugs.length ? ` (${summary.conflictSlugs.join(", ")})` : "";
  return `skills sync: pushed ${summary.pushed}, pulled ${summary.pulled}, conflicts ${summary.conflicts}${conflictSuffix}, secretsExtracted ${summary.secretsExtracted}`;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const HERMES_PENDING_DEPTH_ALERT = 10;
const HERMES_PENDING_AGE_ALERT_MS = 7 * MS_PER_DAY;

/**
 * One line about the Hermes pending outbox, or silence.
 *
 * Runs on the SessionStart hot path, so the cost is one `readdir` plus at most
 * `MAX_PENDING_DIRECTORY_SCAN` stats — the same ceiling the drainer itself applies
 * (`hermes-skill-loop.ts`). Depth is counted from the directory listing (free), while the
 * age probe is bounded: a 5,000-file outbox must not turn every session boot into 5,000 stats.
 * Entries are filtered by the drainer's own naming rule, so a file the drainer will never
 * pick up is never reported as queue depth.
 */
export function hermesPendingOutboxSummary(homeDir: string, nowMs = Date.now(), options: FlowlyPathOptions = {}): string | undefined {
  if (!detectOnboardSurfaces(homeDir, options).includes("hermes")) return undefined;
  try {
    const pendingRoot = hermesSkillPendingRoot(homeDir, options);
    const pendingNames = readdirSync(pendingRoot, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isHermesSkillPendingFileName(entry.name))
      .map((entry) => entry.name)
      .sort();
    if (pendingNames.length === 0) return undefined;
    // Sorted, then truncated to the drainer's scan window: the ages that matter are the ones
    // belonging to the records the drainer would actually process next.
    const mtimes = pendingNames.slice(0, MAX_PENDING_DIRECTORY_SCAN).flatMap((name) => {
      try {
        return [statSync(join(pendingRoot, name)).mtimeMs];
      } catch {
        return [];
      }
    });
    const oldestAgeMs = mtimes.length > 0 ? Math.max(0, nowMs - Math.min(...mtimes)) : 0;
    if (pendingNames.length <= HERMES_PENDING_DEPTH_ALERT && oldestAgeMs <= HERMES_PENDING_AGE_ALERT_MS) {
      return undefined;
    }
    const oldestDays = Math.floor(oldestAgeMs / MS_PER_DAY);
    return `hermes pending outbox: ${pendingNames.length} staged, oldest ${oldestDays}d — nothing drains it; review the bridge`;
  } catch {
    return undefined;
  }
}

/**
 * HUBREV-P4: who, if anyone, must act on this SessionStart's harness self-update. Absent means
 * the report is informational (a cross-surface fork, a provenance refresh, a snoozed or
 * lane-deferred drift) and the session context carries nothing about it; `hub doctor` does.
 */
export type SessionStartHarnessAttention =
  | { kind: "failed"; surfaces: string[] }
  /** Some steps were written before others failed (`applied`/`failed` are `surface/step`). */
  | { kind: "partial"; applied: string[]; failed: string[] }
  | { kind: "restart"; release: string }
  | { kind: "needs-you"; count: number }
  | { kind: "stale" };

export interface HarnessSessionStartUpdate {
  /** The full self-update report (the old SessionStart nag). Recorded for `hub doctor`, never injected. */
  report?: string;
  attention?: SessionStartHarnessAttention;
}

/**
 * SessionStart harness self-update. Auto-heals Serai's own stale copies (the
 * Claude-Code-style "you don't have to do anything" path) and reports whatever still needs the
 * user (locally-modified files, a stale claude-code MCP entry). Returns `{}` when current.
 * Auto-update is on by default; set `SERAI_HARNESS_AUTOUPDATE=0` to opt out (then it only
 * detects + reports). Fail-open: any error yields `{}`, never a broken SessionStart.
 *
 * HUBREV-P4 split the result in two. `report` is the full text the injection used to carry
 * (about 60% of a live SessionStart, most of it cross-surface fork lines); it now goes to
 * `hub doctor` via `recordSessionStartHousekeeping`. `attention` is the structured "someone must
 * act" verdict that `renderSessionStartHousekeepingPointer` turns into at most one line.
 */
export function harnessSessionStartUpdate(home: string, projectRoot: string, surface: AgentSurface, source?: string, options: FlowlyPathOptions = {}): HarnessSessionStartUpdate {
  if (surface !== "claude-code" && surface !== "codex" && surface !== "hermes" && surface !== "flowly") return {};
  const fsSurface = surface as OnboardSurface;
  try {
    const repoRoot = defaultRepoRoot();
    const installed = loadInstalled(home);
    // A genuine client restart (SessionStart source "startup") re-reads hooks, skills, and
    // the MCP registration — so a `pendingRestart` left by a prior `hub update` is satisfied
    // the moment this startup finds nothing new to heal. An in-process clear/compact/resume
    // does NOT reload that config, so it must never clear the flag. Conservative and
    // regression-proof: only an explicit "startup" clears, and only when no fresh heal
    // re-armed it this run (a fresh heal re-sets pendingRestart inside reconcileHarness).
    const clearPendingRestartOnStartup = (): void => {
      if (source !== "startup") return;
      const current = loadInstalled(home);
      if (!current?.pendingRestart) return;
      try { writeInstalled(home, { ...current, pendingRestart: false }); } catch { /* best-effort: never break SessionStart */ }
    };
    const suppressRepoDocWrites = shouldSuppressRepoDocWrites(projectRoot);
    // Snooze window (set by `hub update --snooze 24h`): suppress the auto-write reconcile and
    // degrade the nudge to one terse line until it lapses. Without this, snooze was a dead no-op —
    // the field round-tripped but no consumer read it, so auto-update still fired at full verbosity.
    const snoozedUntil = installed?.snoozedUntil ? Date.parse(installed.snoozedUntil) : NaN;
    if (!Number.isNaN(snoozedUntil) && snoozedUntil > Date.now()) {
      const canonical = buildCanonicalSet(repoRoot, readSkillLayout(home));
      const summary = summarizeDrift(fsSurface, diffSurface(home, projectRoot, fsSurface, canonical, installed, options));
      if (summary.current) { clearPendingRestartOnStartup(); return {}; }
      // The operator snoozed exactly this nag: the report stays available to doctor, the
      // session context stays silent.
      if (suppressRepoDocWrites) {
        return { report: `Serai harness drift detected (snoozed). Inspect with \`${harnessUpdateCommand(fsSurface, summary.unmanaged.length > 0)} --dryRun\`; safe to defer in a lane.` };
      }
      return { report: `Serai harness drift detected (snoozed). Run \`${harnessUpdateCommand(fsSurface, summary.unmanaged.length > 0)}\` when ready.` };
    }
    const autoEnabled = (process.env.SERAI_HARNESS_AUTOUPDATE ?? "1").trim() !== "0";
    if (autoEnabled) {
      const result = reconcileHarness({
        homeDir: home,
        flowlyHome: options.flowlyHome, hermesHome: options.hermesHome,
        repoRoot,
        projectRoot,
        surfaces: [fsSurface],
        auto: true,
        suppressRepoDocWrites,
        nowMs: Date.now(),
        rand: randomUUID().slice(0, 8)
      });
      // Lane-suppressed repo-doc skips are deliberate, not actionable: nudging
      // "run `hub update`" for them sends the lane into an update that (correctly)
      // refuses the same writes, looping the nag forever.
      const needsYou = result.skipped.filter((s) => s.reason !== REPO_DOC_WRITE_SUPPRESSED_REASON);
      const attention = renderHarnessAttention(fsSurface, needsYou, suppressRepoDocWrites, result.crossSurfaceForks);
      if ((result.outcome === "noop" || (result.outcome === "applied" && !result.restartRequired))
        && result.surfaceResults.every((entry) => entry.status !== "failed")) {
        clearPendingRestartOnStartup();
      }
      return {
        report: renderHarnessReconcileResult(result, fsSurface, attention),
        attention: reconcileAttention(result, fsSurface, needsYou.length, suppressRepoDocWrites)
      };
    }
    // Opt-out path: detect + nudge only, never write.
    const canonical = buildCanonicalSet(repoRoot, readSkillLayout(home));
    const diffs = diffSurface(home, projectRoot, fsSurface, canonical, loadInstalled(home), options);
    const summary = summarizeDrift(fsSurface, diffs);
    if (summary.current) { clearPendingRestartOnStartup(); return {}; }
    const drift = [...summary.staleArtifacts, ...summary.missing, ...summary.unmanaged, ...summary.legacyLayout.map((d) => `legacy-layout:${d}`), ...summary.needsProvenance.map((d) => `provenance:${d}`), ...summary.duplicated.map((d) => `duplicate:${d}`)].slice(0, 6).join(", ");
    const adoptionRequired = summary.unmanaged.length > 0;
    if (suppressRepoDocWrites) {
      return { report: `Serai harness is stale vs this CLI's ${canonical.release} (auto-update is off). Inspect with \`${harnessUpdateCommand(fsSurface, adoptionRequired)} --dryRun\`; safe to defer in a lane. Drift: ${drift}.` };
    }
    return {
      report: `Serai harness is stale vs this CLI's ${canonical.release} (auto-update is off). Run \`${harnessUpdateCommand(fsSurface, adoptionRequired)}\` then restart this client. Drift: ${drift}.`,
      attention: { kind: "stale" }
    };
  } catch {
    return {};
  }
}

/** The full self-update report alone — the pre-HUBREV-P4 return shape, kept for its callers. */
export function harnessSessionStartNudge(home: string, projectRoot: string, surface: AgentSurface, source?: string, options: FlowlyPathOptions = {}): string | undefined {
  return harnessSessionStartUpdate(home, projectRoot, surface, source, options).report;
}

/**
 * Only a failure is worth an agent's context inside a fleet lane: lane work defers repo-doc
 * writes by design, and a restart or adoption decision belongs to the operator's own session.
 */
function reconcileAttention(
  result: ReconcileResult,
  fallbackSurface: OnboardSurface,
  needsYouCount: number,
  inLane: boolean
): SessionStartHarnessAttention | undefined {
  const failedSurfaces = [...new Set(result.surfaceResults.filter((entry) => entry.status === "failed").map((entry) => entry.surface))];
  if (result.outcome === "failed" || failedSurfaces.length > 0) {
    // A failure after some writes landed (a skill written, then the manifest refused) is not
    // "failed" with nothing applied: name both halves so the pointer does not undersell the write.
    const applied = result.changed ? renderHarnessAppliedStepList(result) : [];
    if (applied.length > 0 && failedSurfaces.length > 0) {
      return { kind: "partial", applied, failed: renderHarnessFailedSurfaces(result) };
    }
    return { kind: "failed", surfaces: failedSurfaces.length > 0 ? failedSurfaces : [fallbackSurface] };
  }
  if (inLane) return undefined;
  if (result.restartRequired && result.changed) return { kind: "restart", release: result.release };
  if (needsYouCount > 0) return { kind: "needs-you", count: needsYouCount };
  return undefined;
}

/**
 * HUBREV-P4: the ONE line a SessionStart may spend on harness housekeeping, and only when
 * someone must act. Informational reports (forks, provenance refreshes, snoozed or lane-deferred
 * drift) render nothing here; `hub doctor` shows them in full. The Hermes pending-outbox alarm
 * (`hermesPendingOutboxSummary`, past its depth/age threshold: "nothing drains it") is act-now,
 * so it keeps a pointer: alone, or folded into the harness line so there is still one line.
 */
export function renderSessionStartHousekeepingPointer(
  attention: SessionStartHarnessAttention | undefined,
  options: { hermesOutboxAlarm?: boolean } = {}
): string | undefined {
  const harness = harnessAttentionLine(attention);
  if (!options.hermesOutboxAlarm) return harness;
  return harness
    ? `${harness} The Hermes pending outbox is backing up too.`
    : "Serai: the Hermes pending outbox is backing up and nothing drains it — run `hub doctor`.";
}

function harnessAttentionLine(attention: SessionStartHarnessAttention | undefined): string | undefined {
  if (!attention) return undefined;
  switch (attention.kind) {
    case "failed":
      return `Serai harness auto-update failed for ${attention.surfaces.join(", ")} — run \`hub doctor\` for the fix.`;
    case "partial":
      return `Serai harness auto-update partially applied for ${attention.applied.join(", ")}; failed for ${attention.failed.join(", ")} — run \`hub doctor\` for the fix.`;
    case "restart":
      return `Serai harness updated to ${attention.release}; restart this client at a natural break (\`hub doctor\` for details).`;
    case "needs-you":
      return `Serai harness: ${attention.count} item${attention.count === 1 ? "" : "s"} need${attention.count === 1 ? "s" : ""} attention — run \`hub doctor\`.`;
    case "stale":
      return "Serai harness is stale (auto-update is off) — run `hub doctor`.";
  }
}

/**
 * The shipping SessionStart composer for the installed `session-start --harness` path: the
 * handler's budgeted injection, then at most one housekeeping pointer, then the (opt-in) skills
 * sync summary. Stable name on purpose — the L2 bench binds to this renderer (HUBREV-P1/V2).
 */
export function renderSessionStartHarnessInjection(parts: {
  handlerContext: string;
  housekeepingPointer?: string;
  skillsSyncSummary?: string;
}): string {
  return [parts.handlerContext, parts.housekeepingPointer, parts.skillsSyncSummary].filter(Boolean).join("\n\n");
}

/** Local record of the last SessionStart harness report per surface, read by `hub doctor`. */
export const SESSION_START_HOUSEKEEPING_REL = join(".serai", "session-start-housekeeping.json");

export interface SessionStartHousekeepingEntry {
  recordedAt: string;
  projectRoot: string;
  report: string;
  attention?: SessionStartHarnessAttention;
}

interface SessionStartHousekeepingFile {
  version: 1;
  surfaces: Record<string, SessionStartHousekeepingEntry>;
}

function readHousekeepingFile(homeDir: string): SessionStartHousekeepingFile {
  try {
    const parsed = JSON.parse(readFileSync(join(homeDir, SESSION_START_HOUSEKEEPING_REL), "utf8")) as Partial<SessionStartHousekeepingFile>;
    if (parsed && parsed.version === 1 && parsed.surfaces && typeof parsed.surfaces === "object" && !Array.isArray(parsed.surfaces)) {
      return { version: 1, surfaces: parsed.surfaces as Record<string, SessionStartHousekeepingEntry> };
    }
  } catch {
    // Missing or corrupt: start over. This file is a diagnostic cache, never authority.
  }
  return { version: 1, surfaces: {} };
}

/**
 * Keep the report the injection no longer carries. One entry per surface, so a Codex and a
 * Claude Code session never overwrite each other. A current harness removes the entry, so doctor
 * never shows a resolved problem. Unchanged content is not rewritten. Best-effort: SessionStart
 * never fails on this write.
 */
export function recordSessionStartHousekeeping(
  homeDir: string,
  surface: string,
  update: HarnessSessionStartUpdate,
  context: { projectRoot: string; now?: Date }
): void {
  try {
    const file = readHousekeepingFile(homeDir);
    const previous = file.surfaces[surface];
    if (!update.report) {
      if (!previous) return;
      delete file.surfaces[surface];
    } else {
      if (previous && previous.report === update.report && previous.projectRoot === context.projectRoot
        && JSON.stringify(previous.attention ?? null) === JSON.stringify(update.attention ?? null)) return;
      file.surfaces[surface] = {
        recordedAt: (context.now ?? new Date()).toISOString(),
        projectRoot: context.projectRoot,
        report: update.report,
        ...(update.attention ? { attention: update.attention } : {})
      };
    }
    const path = join(homeDir, SESSION_START_HOUSEKEEPING_REL);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    // Diagnostic cache: never break SessionStart.
  }
}

export function readSessionStartHousekeeping(homeDir: string): Record<string, SessionStartHousekeepingEntry> {
  return readHousekeepingFile(homeDir).surfaces;
}
