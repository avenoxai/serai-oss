import { compareMeasurementKeysV2 } from "../measurement-identity.js";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ATTRIBUTION_SCHEMA_VERSION,
  attributionHistoryComparability,
  createAttributionInterpretation,
  readDelayLedger,
  type AttributionInterpretationInput
} from "./attribution-contract.js";
import { readContainedStableJson } from "./perf/report-reader.js";
import type {
  AntipatternEntry,
  DelayLedger,
  LedgerComparison,
  LedgerHistoryComparison,
  LedgerPath,
  LedgerStage,
  PathDelta,
  PathInput,
  RankedCause,
  StageDelta,
  StageInput
} from "./attribution-types.js";

export type {
  AntipatternEntry,
  DelayLedger,
  LedgerComparison,
  LedgerHistoryComparison,
  LedgerPath,
  LedgerStage,
  PathDelta,
  PathInput,
  RankedCause,
  StageDelta,
  StageInput
} from "./attribution-types.js";

/**
 * Delay / cause / performance attribution layer.
 *
 * Builds a per-stage, named-CAUSE DelayLedger from injected stage timings,
 * ranks delay causes hub-wide, flags known anti-patterns, persists each run
 * append-only under `.bench/history/`, rolls a compare-to-previous so any
 * stage regression surfaces, and renders a human-readable ranked report.
 *
 * PURE except for the explicit persistence helpers (`persistLedger`,
 * `loadPreviousLedger`). The scored logic takes a `capturedAt` stamp from the
 * caller and never reads wall-clock.
 *
 * Grounding (numbers the harness already produces):
 *   - session-start warm p50 ~1200ms: ~200ms node+@serai/core import floor +
 *     ~1000ms work (hydrate reads + frame build + ~19.8KB serialize).
 *   - hook warm p50 ~239ms; hook hot-path p50 ~2.64ms.
 *   - context.bundle-frame p50 ~28ms.
 *   - perf collectors' *.ms_estimate (context.compile, frame_cache, outbox,
 *     refresh_structure) and bench_trace timing.ms per decision point.
 */

const EPS = 1e-9;

/** Default ms a stage must slow by to count as a regression in the rolling compare. */
export const DEFAULT_REGRESSION_MS = 5;

/** Relative directory for the append-only run history. Gitignored as scratch. */
export const ATTRIBUTION_HISTORY_DIR = ".bench/history";

/**
 * Known anti-pattern signatures, detected from a path's stage/cause shape even
 * when no explicit `knownAntipattern` flag is set. Each predicate inspects a
 * resolved path (BY IDENTITY — the `path` arg is used, not ignored); matches
 * mark every contributing stage AND name the cause.
 */
interface AntipatternSignature {
  id: string;
  /** Human label surfaced in the report. */
  label: string;
  /** Returns the indices of stages implicated when the signature fires. */
  match: (path: string, stages: LedgerStage[]) => number[];
}

function causeOf(stage: StageInput): string {
  const c = (stage.cause ?? stage.stage).trim();
  return c.length > 0 ? c : stage.stage;
}

/** Normalize a cause label for signature matching (case/spacing-insensitive). */
function normCause(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * EXACT frame-compile match. A stage is a "frame compile" only when its CAUSE or
 * STAGE name is specifically a frame-compile token — not any string that merely
 * contains "compile" and "frame". This deliberately excludes GPU shader
 * compiles, config recompiles, and other compile-shaped noise: those are real
 * delays, but they are NOT the session-start double-frame-compile anti-pattern.
 */
function isFrameCompileToken(token: string): boolean {
  const t = normCause(token);
  return (
    t === "frame compile" ||
    t === "frame-compile" ||
    t.startsWith("frame compile") ||
    t.startsWith("frame-compile") ||
    t.startsWith("bootstrap frame compile") ||
    t.startsWith("sessionstart hook frame compile")
  );
}

/** Indices of stages that are EXACTLY a frame-compile (by cause or stage name). */
function frameCompileStages(stages: LedgerStage[]): number[] {
  const idx: number[] = [];
  for (let i = 0; i < stages.length; i += 1) {
    const s = stages[i]!;
    if (isFrameCompileToken(s.cause) || isFrameCompileToken(s.stage)) idx.push(i);
  }
  return idx;
}

const ANTIPATTERN_SIGNATURES: AntipatternSignature[] = [
  {
    id: "session-start-double-frame-compile",
    label: "session-start double frame-compile (bootstrap frame + SessionStart hook render)",
    match: (path, stages) => {
      // Gated on PATH IDENTITY: only session-start can carry this anti-pattern.
      if (!normCause(path).includes("session-start")) return [];
      const compiles = frameCompileStages(stages);
      // Require ≥2 frame-compile stages on DISTINCT stage names (the bootstrap
      // frame + the SessionStart hook render pair) — two readings of one stage
      // do not count.
      const distinctNames = new Set(compiles.map((i) => normCause(stages[i]!.stage)));
      return distinctNames.size >= 2 ? compiles : [];
    }
  }
];

function roundMs(ms: number): number {
  return Math.round(ms * 1000) / 1000;
}

function roundPct(p: number): number {
  return Math.round(p * 10000) / 10000;
}

interface ResolvedPath {
  path: LedgerPath;
  /** Path-qualified anti-pattern entries produced by signature detection. */
  antipatternEntries: AntipatternEntry[];
}

/**
 * Resolve one input path into a ledger path: validate ms, thread the source
 * tag, compute each stage's pctOfPath, then run anti-pattern signature
 * detection (gated on path identity) to flag stages — emitting one
 * path-qualified `AntipatternEntry` per (path, cause) that fired.
 */
function resolvePath(input: PathInput): ResolvedPath {
  if (!input.path || input.path.trim().length === 0) {
    throw new Error("attribution: path name must be a non-empty string");
  }
  const stages: LedgerStage[] = input.stages.map((s) => {
    if (!Number.isFinite(s.ms) || s.ms < 0) {
      throw new Error(`attribution: stage "${s.stage}" in path "${input.path}" has invalid ms ${String(s.ms)}`);
    }
    return {
      stage: s.stage,
      cause: causeOf(s),
      ms: s.ms,
      pctOfPath: 0,
      source: s.source ?? "estimate",
      knownAntipattern: s.knownAntipattern === true,
      ...(s.note !== undefined ? { note: s.note } : {})
    };
  });

  const totalMs = stages.reduce((sum, s) => sum + s.ms, 0);
  for (const s of stages) {
    s.pctOfPath = totalMs > EPS ? roundPct(s.ms / totalMs) : 0;
    s.ms = roundMs(s.ms);
  }

  // Anti-pattern entries: path-qualified so the flag never smears across other
  // paths that merely share the cause name. Both EXPLICIT per-stage flags and
  // SIGNATURE detection contribute; the first label to claim a (path, cause)
  // wins (explicit flags resolve first, then descriptive signature labels).
  const antipatternEntries: AntipatternEntry[] = [];
  const seen = new Set<string>();
  const recordEntry = (cause: string, label: string): void => {
    const key = `${input.path} ${cause}`;
    if (seen.has(key)) return;
    seen.add(key);
    antipatternEntries.push({ path: input.path, cause, label });
  };

  // 1) Explicit per-stage flags supplied by the caller.
  for (const stage of stages) {
    if (stage.knownAntipattern) recordEntry(stage.cause, "explicit known anti-pattern flag");
  }

  // 2) Signature-based detection (gated on path identity), runs in addition.
  for (const sig of ANTIPATTERN_SIGNATURES) {
    const hits = sig.match(input.path, stages);
    for (const i of hits) {
      const stage = stages[i];
      if (!stage) continue;
      stage.knownAntipattern = true;
      recordEntry(stage.cause, sig.label);
    }
  }

  return { path: { path: input.path, totalMs: roundMs(totalMs), stages }, antipatternEntries };
}

/**
 * Rank delay causes hub-wide: aggregate ms by cause across every path, compute
 * each cause's share of the hub-wide total, carry the anti-pattern flag, sort
 * by ms desc with a stable cause-name tiebreak.
 */
function rankCauses(paths: LedgerPath[], hubTotalMs: number): RankedCause[] {
  const byCause = new Map<string, RankedCause>();
  for (const p of paths) {
    for (const s of p.stages) {
      const existing = byCause.get(s.cause);
      if (existing) {
        existing.ms += s.ms;
        if (!existing.paths.includes(p.path)) existing.paths.push(p.path);
        // Anti-pattern flag is (path, cause)-specific: only record THIS path as
        // flagged when this particular stage was flagged — never smear.
        if (s.knownAntipattern && !existing.antipatternPaths.includes(p.path)) {
          existing.antipatternPaths.push(p.path);
        }
      } else {
        byCause.set(s.cause, {
          cause: s.cause,
          ms: s.ms,
          pctOfHub: 0,
          paths: [p.path],
          antipatternPaths: s.knownAntipattern ? [p.path] : [],
          knownAntipattern: false
        });
      }
    }
  }
  const ranked = [...byCause.values()].map((c) => ({
    ...c,
    ms: roundMs(c.ms),
    pctOfHub: hubTotalMs > EPS ? roundPct(c.ms / hubTotalMs) : 0,
    knownAntipattern: c.antipatternPaths.length > 0
  }));
  ranked.sort((a, b) => (b.ms - a.ms) || compareMeasurementKeysV2(a.cause, b.cause));
  return ranked;
}

/**
 * Build the full delay ledger for one run from injected path/stage timings.
 * `capturedAt` is the caller-supplied stamp — never read from wall-clock here.
 */
export function buildDelayLedger(paths: PathInput[], capturedAt: string, interpretation?: AttributionInterpretationInput): DelayLedger {
  if (typeof capturedAt !== "string" || capturedAt.length === 0) {
    throw new Error("attribution: capturedAt stamp must be a non-empty string");
  }
  const resolved = paths.map(resolvePath);
  const ledgerPaths = resolved.map((r) => r.path);
  const totalMs = roundMs(ledgerPaths.reduce((sum, p) => sum + p.totalMs, 0));
  const rankedCauses = rankCauses(ledgerPaths, totalMs);
  // Path-qualified anti-pattern entries, collected in path order. NOT
  // cause-global: a cause flagged on session-start but legitimate on
  // bundle-frame only appears once, qualified to session-start.
  const antipatterns: AntipatternEntry[] = resolved.flatMap((r) => r.antipatternEntries);
  const ledger: DelayLedger = {
    schemaVersion: ATTRIBUTION_SCHEMA_VERSION,
    capturedAt,
    totalMs,
    paths: ledgerPaths,
    rankedCauses,
    antipatterns
  };
  ledger.interpretation = createAttributionInterpretation(ledger, interpretation);
  return ledger;
}

// ── Rolling compare-to-previous ──────────────────────────────────────────

function stageKey(path: string, cause: string): string {
  return `${path}\0${cause}`;
}

/**
 * Compare a ledger to the immediately-previous ledger so a regression in any
 * stage surfaces. Matches stages by (path, cause). New stages compare against a
 * null previous (treated as 0 baseline → always a "regression" if above
 * threshold). Pure: no clock, no IO.
 */
export function compareLedgers(
  current: DelayLedger,
  previous: DelayLedger | null,
  regressionMs: number = DEFAULT_REGRESSION_MS
): LedgerComparison {
  const prevByKey = new Map<string, LedgerStage>();
  if (previous) {
    for (const p of previous.paths) {
      for (const s of p.stages) prevByKey.set(stageKey(p.path, s.cause), s);
    }
  }

  const stageDeltas: StageDelta[] = [];
  for (const p of current.paths) {
    for (const s of p.stages) {
      const prev = prevByKey.get(stageKey(p.path, s.cause));
      const prevMs = prev ? prev.ms : null;
      const deltaMs = roundMs(s.ms - (prevMs ?? 0));
      const deltaPct = prevMs && prevMs > EPS ? roundPct((s.ms - prevMs) / prevMs) : null;
      stageDeltas.push({
        path: p.path,
        stage: s.stage,
        cause: s.cause,
        prevMs,
        currMs: s.ms,
        deltaMs,
        deltaPct,
        regressed: deltaMs > regressionMs + EPS
      });
    }
  }

  stageDeltas.sort((a, b) => (b.deltaMs - a.deltaMs) || a.path.localeCompare(b.path) || a.stage.localeCompare(b.stage));
  const regressions = stageDeltas.filter((d) => d.regressed);

  // Per-PATH total deltas so a per-path regression can't hide behind a hub-wide
  // net-zero (path A +50ms cancelled by path B -50ms nets 0 but each path moved).
  const prevPathTotals = new Map<string, number>();
  if (previous) {
    for (const p of previous.paths) prevPathTotals.set(p.path, p.totalMs);
  }
  const pathDeltas: PathDelta[] = current.paths.map((p) => {
    const prevMs = prevPathTotals.has(p.path) ? prevPathTotals.get(p.path)! : null;
    return {
      path: p.path,
      prevMs,
      currMs: p.totalMs,
      deltaMs: roundMs(p.totalMs - (prevMs ?? 0))
    };
  });
  pathDeltas.sort((a, b) => (b.deltaMs - a.deltaMs) || a.path.localeCompare(b.path));

  return {
    hasPrevious: previous !== null,
    prevCapturedAt: previous ? previous.capturedAt : null,
    totalMsDelta: roundMs(current.totalMs - (previous ? previous.totalMs : 0)),
    pathDeltas,
    stageDeltas,
    regressions
  };
}

/** Admit historical meaning before using the existing numeric comparator. */
export function compareLedgerHistory(
  current: DelayLedger,
  previous: DelayLedger | null,
  regressionMs: number = DEFAULT_REGRESSION_MS,
  historyIssues: readonly string[] = []
): LedgerHistoryComparison {
  const admission = attributionHistoryComparability(current, previous);
  const comparability = historyIssues.length === 0 ? admission : {
    status: admission.status === "BREAK" ? "BREAK" as const : "UNKNOWN" as const,
    reasons: [...new Set([...admission.reasons, ...historyIssues])]
  };
  if (comparability.status === "COMPARABLE") {
    return { ...compareLedgers(current, previous, regressionMs), comparability };
  }
  return {
    hasPrevious: previous !== null,
    prevCapturedAt: previous?.capturedAt ?? null,
    comparability,
    totalMsDelta: null,
    pathDeltas: [],
    stageDeltas: [],
    regressions: []
  };
}

// ── Append-only persistence ──────────────────────────────────────────────

function sanitizeStamp(capturedAt: string): string {
  return capturedAt.replace(/[^0-9A-Za-z]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Absolute path a ledger with this stamp will be written to under `root`. */
export function ledgerHistoryPath(root: string, capturedAt: string): string {
  return join(root, ATTRIBUTION_HISTORY_DIR, `${sanitizeStamp(capturedAt)}.json`);
}

/**
 * Persist a ledger append-only to `.bench/history/<stamp>.json` under `root`.
 * Creates the directory if absent. Returns the absolute file path written.
 */
export function persistLedger(ledger: DelayLedger, root: string): string {
  const dir = checkedHistoryDirectory(root, true)!;
  const file = ledgerHistoryPath(root, ledger.capturedAt);
  const bytes = `${JSON.stringify(ledger, null, 2)}\n`;
  const temporary = join(dir, `.attribution-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // An identical replay is idempotent. A collision can never replace an earlier run,
      // including when two different stamps sanitize to the same filename.
      let identical = false;
      try {
        const existing = readContainedStableJson(root, file);
        identical = existing.bytes === Buffer.byteLength(bytes) && existing.sha256 === createHash("sha256").update(bytes).digest("hex");
      } catch { /* A malformed, moved or linked destination is occupied, never replaceable. */ }
      if (!identical) {
        throw new Error("Attribution history stamp already exists with different evidence");
      }
    }
  } finally {
    unlinkSync(temporary);
  }
  return file;
}

function checkedHistoryDirectory(rootInput: string, create: boolean): string | null {
  const root = resolve(rootInput);
  let current = root;
  for (const segment of ["", ".bench", "history"]) {
    if (segment) current = join(current, segment);
    let stat;
    try { stat = lstatSync(current); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!create) return null;
      mkdirSync(current, { mode: 0o700 });
      stat = lstatSync(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Attribution history requires ordinary directories");
    if (!segment && realpathSync(current) !== current) throw new Error("Attribution history requires ordinary directories");
  }
  return current;
}

function isLedgerFile(name: string): boolean {
  return name.endsWith(".json");
}

/**
 * Decide whether `candidate` is more-recent than `best`. "Most recent" is keyed
 * on the parsed CHRONOLOGY of `capturedAt` (Date.parse), so a non-ISO `--stamp`
 * can't mis-rank by lexical accident (e.g. "9" > "10" lexically). When both
 * parse to the same instant — or neither parses — it falls back to a lexical
 * tiebreak so the order is still deterministic.
 */
function isMoreRecent(candidate: string, best: string): boolean {
  const c = Date.parse(candidate);
  const b = Date.parse(best);
  const cOk = !Number.isNaN(c);
  const bOk = !Number.isNaN(b);
  if (cOk && bOk) {
    if (c !== b) return c > b;
    return candidate > best; // same instant → lexical tiebreak
  }
  if (cOk && !bOk) return true; // a parseable stamp beats an unparseable one
  if (!cOk && bOk) return false;
  return candidate > best; // neither parses → lexical fallback
}

/**
 * Load the most-recent previously-persisted ledger under `root`, EXCLUDING the
 * one matching `excludeCapturedAt` (so a just-written current run doesn't
 * compare against itself). Returns null when no prior history exists.
 *
 * "Most recent" is decided by the persisted `capturedAt` field parsed as a
 * timestamp (Date.parse), not by filesystem mtime — deterministic, and robust
 * to a non-ISO stamp that would mis-rank under a naive lexical compare.
 */
export interface AttributionHistoryInspection {
  previous: DelayLedger | null;
  /** Malformed/unreadable history is visible and cannot be skipped to borrow an older result. */
  issues: string[];
}

export function inspectAttributionHistory(root: string, excludeCapturedAt?: string): AttributionHistoryInspection {
  let dir: string | null;
  try { dir = checkedHistoryDirectory(root, false); }
  catch { return { previous: null, issues: ["ATTRIBUTION_HISTORY_UNAVAILABLE"] }; }
  if (!dir) return { previous: null, issues: [] };
  let entries: string[];
  try { entries = readdirSync(dir).filter(isLedgerFile).sort(); }
  catch { return { previous: null, issues: ["ATTRIBUTION_HISTORY_UNAVAILABLE"] }; }
  let best: DelayLedger | null = null;
  const issues: string[] = [];
  for (const entry of entries) {
    let parsed: DelayLedger | null;
    try {
      if (entry.startsWith(".env")) throw new Error("secret-shaped history path refused");
      parsed = readDelayLedger(readContainedStableJson(root, join(dir, entry)).value);
    } catch {
      issues.push("ATTRIBUTION_HISTORY_ARTIFACT_UNREADABLE");
      continue;
    }
    if (!parsed) {
      issues.push("ATTRIBUTION_HISTORY_ARTIFACT_INVALID");
      continue;
    }
    if (excludeCapturedAt !== undefined && parsed.capturedAt === excludeCapturedAt) continue;
    if (best === null || isMoreRecent(parsed.capturedAt, best.capturedAt)) best = parsed;
  }
  return { previous: best, issues: [...new Set(issues)] };
}

export function loadPreviousLedger(root: string, excludeCapturedAt?: string): DelayLedger | null {
  return inspectAttributionHistory(root, excludeCapturedAt).previous;
}

// ── Human-readable ranked report ─────────────────────────────────────────

function fmtMs(ms: number): string {
  return `${ms.toFixed(1)}ms`;
}

function fmtPct(p: number): string {
  return `${(p * 100).toFixed(1)}%`;
}

function fmtSignedMs(ms: number): string {
  const sign = ms > 0 ? "+" : ms < 0 ? "" : "±";
  return `${sign}${ms.toFixed(1)}ms`;
}

/**
 * Render a human-readable ranked attribution report. Pure — string only.
 * When `comparison` is supplied, appends the rolling regression section.
 */
export function renderAttributionReport(ledger: DelayLedger, comparison?: LedgerComparison | LedgerHistoryComparison): string {
  const lines: string[] = [];
  lines.push(`Serai delay attribution — ${ledger.capturedAt}`);
  lines.push(`Hub total: ${fmtMs(ledger.totalMs)} across ${ledger.paths.length} path(s)`);
  lines.push(`Interpretation: ${ledger.interpretation?.measurementVersion ?? "legacy/unversioned"}`);
  lines.push("");

  lines.push("Top delay causes (hub-wide):");
  if (ledger.rankedCauses.length === 0) {
    lines.push("  (none)");
  } else {
    ledger.rankedCauses.forEach((c, i) => {
      // The anti-pattern flag is path-qualified: name ONLY the paths where this
      // cause was actually flagged, so a cause that is legitimate elsewhere does
      // not inherit the banner hub-wide.
      const flag = c.knownAntipattern ? `  [ANTI-PATTERN in ${c.antipatternPaths.join(", ")}]` : "";
      const where = c.paths.length > 1 ? ` (${c.paths.join(", ")})` : ` (${c.paths[0] ?? "-"})`;
      lines.push(`  ${i + 1}. ${c.cause} — ${fmtMs(c.ms)} (${fmtPct(c.pctOfHub)} of hub)${where}${flag}`);
    });
  }
  lines.push("");

  for (const p of ledger.paths) {
    lines.push(`Path ${p.path} — ${fmtMs(p.totalMs)}:`);
    if (p.stages.length === 0) {
      lines.push("    (no stages)");
    } else {
      for (const s of p.stages) {
        const flag = s.knownAntipattern ? "  [ANTI-PATTERN]" : "";
        // Mark estimate stages so a hand-derived split is never mistaken for a
        // live measurement. Measured stages carry no marker.
        const est = s.source === "estimate" ? " [est]" : "";
        const note = s.note ? `  — ${s.note}` : "";
        const causeSuffix = s.cause !== s.stage ? ` <${s.cause}>` : "";
        lines.push(`    ${s.stage}${causeSuffix}: ${fmtMs(s.ms)}${est} (${fmtPct(s.pctOfPath)} of path)${flag}${note}`);
      }
    }
    lines.push("");
  }

  if (ledger.antipatterns.length > 0) {
    lines.push("Known anti-patterns detected:");
    // Path-qualified: "<cause> (<path>) — <label>" so the flag is always tied to
    // the path it fired on.
    for (const a of ledger.antipatterns) lines.push(`  - ${a.cause} (${a.path}) — ${a.label}`);
    lines.push("");
  }

  if (comparison) {
    const admission = "comparability" in comparison ? comparison.comparability : undefined;
    if (admission && admission.status !== "COMPARABLE" && admission.status !== "NO_PREVIOUS") {
      lines.push(`Rolling compare: ${admission.status} — ${admission.reasons.join(", ")}.`);
      lines.push("Historical deltas unavailable; current path evidence remains above.");
      return lines.join("\n").trimEnd() + "\n";
    }
    lines.push(
      comparison.hasPrevious && comparison.totalMsDelta !== null
        ? `Rolling compare vs ${comparison.prevCapturedAt} — hub ${fmtSignedMs(comparison.totalMsDelta)}:`
        : "Rolling compare: no previous ledger (first run)."
    );
    if (comparison.hasPrevious) {
      // Surface per-path total moves so a per-path regression cannot hide behind
      // a hub-wide net-zero. Only non-trivial moves (>0.05ms either way) shown.
      const movedPaths = comparison.pathDeltas.filter((d) => Math.abs(d.deltaMs) > 0.05);
      if (movedPaths.length > 0) {
        lines.push("  Per-path total moves:");
        for (const d of movedPaths) {
          lines.push(`    path ${d.path} ${fmtSignedMs(d.deltaMs)} (${fmtMs(d.currMs)})`);
        }
      }
      if (comparison.regressions.length === 0) {
        lines.push("  No stage regressions.");
      } else {
        lines.push(`  ${comparison.regressions.length} stage regression(s):`);
        for (const r of comparison.regressions) {
          const pct = r.deltaPct === null ? "new" : fmtPct(r.deltaPct);
          lines.push(`    ${r.path} / ${r.stage} <${r.cause}>: ${fmtSignedMs(r.deltaMs)} (${pct})`);
        }
      }
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}

// ── One-shot dogfood entry: build → persist → compare → report ────────────

export interface AttributionRunResult {
  ledger: DelayLedger;
  comparison: LedgerHistoryComparison;
  /** Absolute history file written (null when persistence disabled). */
  historyPath: string | null;
  report: string;
}

export interface AttributionRunOptions {
  paths: PathInput[];
  /** Caller-supplied stamp — never wall-clock inside scored logic. */
  capturedAt: string;
  /** Repo root the `.bench/history/` dir lives under. */
  root: string;
  /** Skip writing/reading history (pure compute + report). Default false. */
  noPersist?: boolean;
  regressionMs?: number;
  /** Missing context produces an explicit UNKNOWN continuity result, never an inferred identity. */
  interpretation?: AttributionInterpretationInput;
}

/**
 * Dogfood entry point: build the ledger, load the previous one, roll the
 * compare, persist append-only (unless disabled), and render the report. The
 * previous ledger is loaded BEFORE the current run is written so a fresh stamp
 * never compares against itself.
 */
export function runAttribution(options: AttributionRunOptions): AttributionRunResult {
  const ledger = buildDelayLedger(options.paths, options.capturedAt, options.interpretation);
  const history = options.noPersist
    ? { previous: null, issues: [] }
    : inspectAttributionHistory(options.root, options.capturedAt);
  const comparison = compareLedgerHistory(ledger, history.previous, options.regressionMs ?? DEFAULT_REGRESSION_MS, history.issues);
  const historyPath = options.noPersist ? null : persistLedger(ledger, options.root);
  const report = renderAttributionReport(ledger, comparison);
  return { ledger, comparison, historyPath, report };
}
