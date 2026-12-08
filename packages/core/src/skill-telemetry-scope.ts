/**
 * SKR-5 — bench-fixture quarantine for skill telemetry.
 *
 * The `hub bench-l2` golden corpus seeds synthetic `bench-*` skills into a real
 * workspace, and every load the battery performs mints a real
 * `skill_usage_records` row from that skill's NAME. On 2026-09-05 that made
 * 46.5% of `skill_candidates`, 51.9% of all skill loads and 12 of the 15
 * most-loaded "skills" synthetic — see
 * `reports/skill-system-review-0905/lanes/L4-live-flywheel-numbers.md` §1–2
 * (finding F). Every skill aggregate, dashboard tile and promotion signal was
 * therefore roughly half fixture.
 *
 * This module is the single discriminator every aggregation/read seam consults so
 * model- and human-facing skill numbers describe REAL adoption. Three signals, in
 * order of authority:
 *
 *   1. The stamp the bench seeder writes at the source
 *      (`apps/cli/src/bench/l2-seed.ts`): `metadata.bench === true` and
 *      `metadata.source === "bench"`.
 *   2. `evidence.bench === true` — the LEGACY stamp the same seeder has always
 *      written on every candidate it mints. This carries the whole existing corpus
 *      with no backfill, and it is the only signal that reaches the 58% of corpus
 *      fixtures whose name carries no prefix at all (78 of the 134 `hubSeed.skills`
 *      entries under `packages/bench/battery/`), three of which reuse the exact
 *      names of real repo skills: `serai-memory`, `serai-documents`,
 *      `serai-skill-forge`. Nothing but the bench seeder ever writes this key.
 *   3. The `bench-` name/slug prefix — the last fallback, for the usage rows the
 *      runtime derives from a bench skill's NAME (that path sees neither stamp).
 *
 * Deliberately NOT a deletion and NOT a scope change: bench rows stay durable and
 * auditable, they just stop being counted as production adoption. Bench tooling
 * and bench-corpus tests opt back in explicitly with `includeBench: true`.
 *
 * The prefix test is case SENSITIVE on purpose: `bench-` is a machine-minted
 * namespace, while `Bench-Press-Log` is a plausible human skill name that must
 * never be silently erased from the operator's numbers.
 */

/** Machine-minted namespace for every golden-corpus skill. Case-sensitive. */
export const BENCH_SKILL_NAME_PREFIX = "bench-";

/**
 * The minimum shape a row must expose to be classified. Deliberately structural,
 * not nominal: `SkillCandidate` (name + metadata + evidence), `SkillUsageRecord`
 * (name + metadata), dashboard rows, and bare `{ slug }` hint records all satisfy it.
 */
export interface BenchSkillRecordShape {
  name?: string;
  slug?: string;
  metadata?: unknown;
  /** `SkillCandidate.evidence`. Absent on `SkillUsageRecord` and on dashboard rows. */
  evidence?: unknown;
}

export interface BenchSkillScopeOptions {
  /**
   * Opt bench rows back IN. Bench tooling and bench-corpus tests pass `true`;
   * every production count/rate/top-N leaves it false so fixtures stay quarantined.
   */
  includeBench?: boolean;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function hasBenchPrefix(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(BENCH_SKILL_NAME_PREFIX);
}

/**
 * True when a skill-shaped row is a bench-corpus fixture rather than production
 * procedural memory. Malformed metadata/evidence (string, array, null, number) is
 * treated as absent rather than throwing — telemetry rows come from the wire and a
 * classification helper must never be the thing that fails a dashboard read.
 */
export function isBenchSkillRecord(record: BenchSkillRecordShape | null | undefined): boolean {
  if (!record || typeof record !== "object") return false;
  if (hasBenchPrefix(record.name) || hasBenchPrefix(record.slug)) return true;
  // Strict equality everywhere, not truthiness: `bench: "false"` and `bench: 0` are
  // malformed stamps, and guessing at them would quarantine rows nobody marked.
  const metadata = objectRecord(record.metadata);
  if (metadata && (metadata.bench === true || metadata.source === "bench")) return true;
  const evidence = objectRecord(record.evidence);
  return evidence?.bench === true;
}

/**
 * Drop bench-corpus fixtures from a row list. Returns a NEW array (never mutates
 * or aliases the input) so callers can keep the unfiltered list for provenance.
 * `includeBench: true` returns every row, still copied.
 */
export function excludeBenchSkills<T extends BenchSkillRecordShape>(
  rows: readonly T[] | undefined,
  options: BenchSkillScopeOptions = {}
): T[] {
  const list = rows ? [...rows] : [];
  if (options.includeBench) return list;
  return list.filter((row) => !isBenchSkillRecord(row));
}
