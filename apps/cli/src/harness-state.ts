import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";

import { writePrivateConfigFile } from "./private-config-file.js";
import type { SurfaceProjectionProbe } from "./skill-projection.js";

/**
 * Durable record of what `hub connect` / `hub update` last wrote to this home —
 * the only thing that lets us tell "Serai's own stale copy" (safe to overwrite)
 * apart from "a human or another agent edited this hub file" (never clobber).
 *
 * Lives at `~/.serai/harness.json` (0600, atomic tmp+rename). It is advisory: a
 * missing or corrupt file degrades to "no record" and is re-stamped on the next
 * connect/update — it must never crash `doctor` or the SessionStart hook.
 */

export type HarnessArtifactClass = "skill" | "hook" | "mcp" | "memory" | "runtime";

/**
 * Per-artifact disk status, derived from three hashes (canonical / installed /
 * disk). This is the safety core of the whole feature.
 */
export type ArtifactStatus =
  /** disk === canonical: nothing to do. */
  | "up-to-date"
  /** absent on disk. */
  | "missing"
  /** disk === installed but installed !== canonical: Serai's own old copy — overwrite-safe. */
  | "stale"
  /** disk !== installed and disk !== canonical: a human/other agent touched it — never clobber. */
  | "locally-modified"
  /** present and differs from canonical, but no install record exists to prove provenance. */
  | "unmanaged"
  /**
   * @deprecated Never assigned, and never persisted (`InstalledArtifactRecord` stores no status).
   * Cross-surface byte forks are reported by `collectCrossSurfaceSkillForks` instead of being
   * stamped onto each copy: overwriting a copy's own status here made `hub update` skip healthy and
   * auto-healable copies alike (SKR-33), and no flag could reach them. Retained for one reason only
   * — it is the vocabulary the regression pins use to assert its ABSENCE (`isAutoHealable` in
   * `harness-state.test.ts`; `skipped` never carrying it in the reconcile/provenance/fork suites).
   */
  | "diverged";

export interface InstalledArtifactRecord {
  class: HarnessArtifactClass;
  /** sha256 of the bytes Serai last wrote for this artifact. */
  installedHash: string;
  ownership: "hub";
}

export interface InstalledHarness {
  schemaVersion: 1;
  /** Display label of the release last installed (cosmetic, never a drift key). */
  release: string;
  /** The content-addressed bundle fingerprint last installed (the drift key). */
  bundleVersion: string;
  hubUrl?: string;
  installedAt: string;
  /** Until this ISO timestamp, the SessionStart drift nudge degrades to one terse line. */
  snoozedUntil?: string;
  /** Set by `hub update` so the next session shows "restart to load" not "run update". */
  pendingRestart?: boolean;
  /** perSurface[surface][artifactId] -> record. */
  perSurface: Record<string, Record<string, InstalledArtifactRecord>>;
  /**
   * S8/N11: the last per-surface skill-projection probe, keyed by surface.
   *
   * Additive and advisory — a home written by an older CLI simply has none, and a probe
   * that fails flips that ONE surface to generated do-not-edit copies without touching
   * the others. Recorded rather than decided once because two of the three host verdicts
   * are version-bound and hermes' is state-bound (a second real copy of a slug appearing
   * in `~/.hermes/skills` is enough to make it refuse the slug outright).
   */
  projectionProbes?: Record<string, SurfaceProjectionProbe>;
}

function readProjectionProbes(value: unknown): Record<string, SurfaceProjectionProbe> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, SurfaceProjectionProbe> = {};
  for (const [surface, probe] of Object.entries(value as Record<string, unknown>)) {
    if (!probe || typeof probe !== "object" || Array.isArray(probe)) continue;
    const record = probe as Partial<SurfaceProjectionProbe>;
    if (typeof record.slug !== "string" || typeof record.probedAt !== "string") continue;
    if (typeof record.projectionResolves !== "boolean" || typeof record.realpathInsideCanonicalTree !== "boolean") continue;
    if (typeof record.hostCandidateCount !== "number" || !Number.isSafeInteger(record.hostCandidateCount)) continue;
    if (typeof record.ok !== "boolean" || (record.mode !== "symlink" && record.mode !== "copy")) continue;
    out[surface] = { ...(record as SurfaceProjectionProbe), surface };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Merge fresh probes into an installed-harness record. Pure: the caller decides whether a
 * write is warranted, so a read-only path (doctor) can probe without persisting.
 */
export function withProjectionProbes(
  state: InstalledHarness,
  probes: readonly SurfaceProjectionProbe[]
): InstalledHarness {
  if (probes.length === 0) return state;
  const next = { ...(state.projectionProbes ?? {}) };
  for (const probe of probes) next[probe.surface] = probe;
  return { ...state, projectionProbes: next };
}

/** The recorded probe for a surface, or `undefined` when it has never been probed. */
export function projectionProbeFor(state: InstalledHarness | undefined, surface: string): SurfaceProjectionProbe | undefined {
  return state?.projectionProbes?.[surface];
}

export function harnessStatePath(homeDir: string): string {
  return join(homeDir, ".serai", "harness.json");
}

/**
 * Read the installed-harness record. Returns `undefined` for a missing, empty,
 * unparseable, or structurally-invalid file — the caller treats that as "no
 * record" and re-stamps. Never throws.
 */
export function loadInstalled(homeDir: string): InstalledHarness | undefined {
  const path = harnessStatePath(homeDir);
  if (!existsSync(path)) return undefined;
  try {
    const raw = readFileSync(path, "utf8");
    if (!raw.trim()) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Partial<InstalledHarness>;
    if (record.schemaVersion !== 1) return undefined;
    const probes = readProjectionProbes(record.projectionProbes);
    if (typeof record.bundleVersion !== "string" || !record.bundleVersion) return undefined;
    if (!record.perSurface || typeof record.perSurface !== "object") return undefined;
    return {
      schemaVersion: 1,
      release: typeof record.release === "string" ? record.release : "",
      bundleVersion: record.bundleVersion,
      hubUrl: typeof record.hubUrl === "string" ? record.hubUrl : undefined,
      installedAt: typeof record.installedAt === "string" ? record.installedAt : "",
      snoozedUntil: typeof record.snoozedUntil === "string" ? record.snoozedUntil : undefined,
      pendingRestart: record.pendingRestart === true,
      perSurface: record.perSurface as InstalledHarness["perSurface"],
      ...(probes ? { projectionProbes: probes } : {})
    };
  } catch {
    return undefined;
  }
}

/**
 * Persist the installed-harness record atomically (0600 under a 0700 dir). Staging runs
 * through the shared private-config writer, so the intermediate file carries an
 * unpredictable `harness.json.<uuid>.tmp` name rather than the guessable `<path>.tmp`
 * a local process could pre-create (PRLAND-FU1 / PR #21 MINOR-1). That writer refuses a
 * symlinked or foreign-owned target instead of following it; callers already treat a
 * failed manifest write as a partial application rather than a crash.
 */
export function writeInstalled(homeDir: string, state: InstalledHarness): void {
  writePrivateConfigFile(
    harnessStatePath(homeDir),
    `${JSON.stringify(state, null, 2)}\n`,
    { stagingStem: "harness.json" }
  );
}

/** Remove the installed-harness record (used by `hub disconnect --purge`). Idempotent. */
export function removeInstalled(homeDir: string): boolean {
  const path = harnessStatePath(homeDir);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

/**
 * The three-hash classifier. `installedHash` is the recorded hash of what Serai
 * last wrote (undefined when there is no record for this artifact).
 *
 * - disk === canonical            -> up-to-date  (note: wins regardless of record — disk-matches-canonical is ground truth and self-heals a lost stamp)
 * - disk absent                   -> missing
 * - disk === installed != canon   -> stale       (our own old copy)
 * - disk != installed, no record  -> unmanaged    (present, differs, unprovable provenance)
 * - otherwise                     -> locally-modified
 */
export function classifyArtifact(
  diskHash: string | null,
  canonicalHash: string,
  installedHash: string | undefined
): ArtifactStatus {
  if (diskHash !== null && diskHash === canonicalHash) return "up-to-date";
  if (diskHash === null) return "missing";
  if (installedHash !== undefined && diskHash === installedHash) return "stale";
  if (installedHash === undefined) return "unmanaged";
  return "locally-modified";
}

/** A status that `hub update` may safely auto-heal (write canonical over it). */
export function isAutoHealable(status: ArtifactStatus): boolean {
  return status === "stale" || status === "missing";
}

const BACKUP_ROOT_REL = join(".serai", "backups", "harness");
const DEFAULT_HARNESS_BACKUP_KEEP = 5;

function harnessBackupKeep(): number {
  const parsed = Number(process.env.SERAI_HARNESS_BACKUP_KEEP?.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_HARNESS_BACKUP_KEEP;
}

function pruneHarnessBackups(homeDir: string, currentRunId: string): void {
  const root = join(homeDir, BACKUP_ROOT_REL);
  const runIds = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a));
  const keep = new Set([currentRunId, ...runIds.filter((runId) => runId !== currentRunId)].slice(0, harnessBackupKeep()));
  for (const runId of runIds) {
    if (!keep.has(runId)) rmSync(join(root, runId), { recursive: true, force: true });
  }
}

/**
 * A collision-free backup run id: sortable timestamp + pid + a short random
 * suffix so two concurrent `hub update`s never share a directory. Pass an
 * explicit `nowMs` in tests (fake timers) for determinism.
 */
export function backupRunId(nowMs: number, rand: string): string {
  const iso = new Date(nowMs).toISOString().replace(/[:.]/g, "-");
  return `${iso}-${process.pid}-${rand}`;
}

/**
 * Back up `bytes` under `~/.serai/backups/harness/<runId>/<surface>/<safeLabel>`
 * before it is overwritten, so any reconcile is reversible. Returns the backup
 * path written.
 */
export function writeBackup(
  homeDir: string,
  runId: string,
  surface: string,
  artifactLabel: string,
  bytes: string
): string {
  const safe = artifactLabel.replace(/[^A-Za-z0-9._-]+/g, "_");
  const dir = join(homeDir, BACKUP_ROOT_REL, runId, surface);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, safe);
  writeFileSync(path, bytes, "utf8");
  // Retention is housekeeping. The backup above is already written, so an old run that cannot be
  // listed or removed must not be reported as a backup that failed.
  try { pruneHarnessBackups(homeDir, runId); } catch { /* an older run stays; this backup stands */ }
  return path;
}

export function backupRunDir(homeDir: string, runId: string): string {
  return join(homeDir, BACKUP_ROOT_REL, runId);
}
