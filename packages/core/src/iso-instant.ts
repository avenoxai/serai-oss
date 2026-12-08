// The ONE strict ISO-8601 instant parser shared by every surface that accepts an operator- or
// agent-supplied timestamp (CLI `--since` / `--sinceTime` windows, dataset `observed_at` operands,
// run-event and task-point bounds).
//
// Why this module exists: regex + `Date.parse` is NOT a validator. `Date.parse` silently NORMALIZES
// impossible calendar instants — `2026-02-30T00:00:00Z` becomes March 2nd, `2026-13-01T00:00:00Z`
// becomes January 2027, `2026-06-11T25:00:00Z` becomes the next day — so a regex that only checks
// digit SHAPE lets an operator pass a window bound that silently means a different day than the one
// they typed. Every calendar field is range-checked here BEFORE an instant is produced, and the
// constructed Date is round-tripped back to its UTC fields so nothing that normalized can escape.
//
// `Date.parse` also TRUNCATES sub-millisecond precision, which makes `.000500Z` and `.000400Z`
// compare equal. Callers that order events therefore get `epochNanos` (exact, offset folded in) and
// must compare on that, never on `epochMs`.
//
// Deterministic and dependency-free by construction: no clock read, no locale, no `Date.parse`.

/**
 * Strict RFC3339-shaped grammar: a full calendar date, a time-of-day, and a MANDATORY zone
 * designator (`Z`/`z` or `±HH:MM` / `±HHMM`). The mandatory zone is what keeps TS↔Postgres parity
 * exact — a zone-less string is local time in JS but session-TZ in Postgres, so it can never be
 * admitted. Seconds and 1-9 fractional digits are optional; fractions require seconds.
 */
const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))$/;

const NANOS_PER_MS = 1_000_000;
const NANOS_PER_MS_BIG = 1_000_000n;
const NANOS_PER_MINUTE_BIG = 60_000_000_000n;
const MS_PER_MINUTE = 60_000;

/** A parsed instant plus the calendar fields exactly as written. */
export interface IsoInstant {
  /**
   * Epoch milliseconds, floored (never rounded) from the exact instant. Matches `Date.parse` for
   * millisecond-precision input. Lossy for finer input — order on {@link epochNanos} instead.
   */
  epochMs: number;
  /** Exact epoch nanoseconds: sub-millisecond digits preserved, the zone offset folded in. */
  epochNanos: bigint;
  /** Calendar year as written (four digits). */
  year: number;
  /** Calendar month as written, 1-12. */
  month: number;
  /** Calendar day as written, 1-31 and valid for {@link month}/{@link year}. */
  day: number;
  /** Hour as written, 0-23. */
  hour: number;
  /** Minute as written, 0-59. */
  minute: number;
  /** Second as written, 0-59 (0 when the grammar omitted seconds). */
  second: number;
  /** Fractional seconds in nanoseconds, 0-999_999_999 (0 when absent). */
  fractionNanos: number;
  /** Zone offset in minutes east of UTC; 0 for a `Z` designator and for `+00:00`. */
  offsetMinutes: number;
  /** True when the zone was spelled `Z`/`z` rather than a numeric offset. */
  utcDesignator: boolean;
}

/** Proleptic Gregorian leap rule — the same rule Postgres and the ES Date object use. */
export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Days in a 1-12 month for a given year; 0 for an out-of-range month. */
export function daysInMonth(year: number, month: number): number {
  if (month < 1 || month > 12) return 0;
  return [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}

/**
 * Parse a strict, zoned ISO-8601 instant. Returns `null` — never throws, never guesses — when the
 * operand is not a string, does not match the zoned grammar, or names a calendar-impossible
 * instant (month 13, February 30, hour 25, minute/second 60, offset ±99:99).
 */
export function parseIsoInstant(value: unknown): IsoInstant | null {
  if (typeof value !== "string") return null;
  const match = ISO_INSTANT.exec(value);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const fractionNanos = match[7] === undefined ? 0 : Number(match[7].padEnd(9, "0"));

  // Calendar-field gate. This is the whole point of the module: it runs BEFORE any Date is built,
  // so a value that would have been normalized is rejected instead of silently relocated.
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const utcDesignator = match[8] !== undefined;
  let offsetMinutes = 0;
  if (!utcDesignator) {
    const offsetHour = Number(match[10]);
    const offsetMinute = Number(match[11]);
    if (offsetHour > 23 || offsetMinute > 59) return null;
    offsetMinutes = (match[9] === "-" ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  }

  // `Date.UTC` maps years 0-99 into 1900-1999; `setUTCFullYear` does not, so build the wall clock
  // field-wise and keep four-digit years honest.
  const wall = new Date(0);
  wall.setUTCFullYear(year, month - 1, day);
  wall.setUTCHours(hour, minute, second, 0);
  const wallMs = wall.getTime();
  if (!Number.isFinite(wallMs)) return null;

  // Round-trip guard: re-serialize the constructed instant back to UTC calendar fields and require
  // them to equal what was written. Anything the Date object normalized (or clamped at the ±8.64e15
  // representable range) fails here rather than becoming a different instant downstream.
  if (
    wall.getUTCFullYear() !== year ||
    wall.getUTCMonth() !== month - 1 ||
    wall.getUTCDate() !== day ||
    wall.getUTCHours() !== hour ||
    wall.getUTCMinutes() !== minute ||
    wall.getUTCSeconds() !== second
  ) {
    return null;
  }

  const epochNanos =
    BigInt(wallMs) * NANOS_PER_MS_BIG -
    BigInt(offsetMinutes) * NANOS_PER_MINUTE_BIG +
    BigInt(fractionNanos);
  // Floor, not round: `.000999Z` is still within millisecond 0, exactly as `Date.parse` reports it.
  const epochMs = wallMs - offsetMinutes * MS_PER_MINUTE + Math.floor(fractionNanos / NANOS_PER_MS);

  return {
    epochMs,
    epochNanos,
    year,
    month,
    day,
    hour,
    minute,
    second,
    fractionNanos,
    offsetMinutes,
    utcDesignator
  };
}

/** True when `value` is a strict, zoned, calendar-possible ISO-8601 instant. */
export function isIsoInstant(value: unknown): boolean {
  return parseIsoInstant(value) !== null;
}

/** Epoch milliseconds for a strict instant, or `null`. Convenience over {@link parseIsoInstant}. */
export function isoInstantToEpochMs(value: unknown): number | null {
  return parseIsoInstant(value)?.epochMs ?? null;
}

/**
 * Exact epoch nanoseconds for a strict instant, or `null`. Use this for ordering — `epochMs`
 * collapses `.000500Z` and `.000400Z` onto the same millisecond.
 */
export function isoInstantToEpochNanos(value: unknown): bigint | null {
  return parseIsoInstant(value)?.epochNanos ?? null;
}

/**
 * A total order over stored timestamp strings: strict instants first, by instant (equal instants by
 * their string), then values that do not parse, by string. A row written before its timestamp was
 * validated can carry an offset ("+03:00"), so a plain string compare mis-orders it. Falling back to a
 * string compare only when ONE side fails to parse is not transitive, hence the two groups.
 */
export function compareIsoInstants(left: string, right: string): number {
  const a = isoInstantToEpochNanos(left);
  const b = isoInstantToEpochNanos(right);
  if (a !== null && b !== null && a !== b) return a < b ? -1 : 1;
  if ((a === null) !== (b === null)) return a === null ? 1 : -1;
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Whether `value` is at or before `clock`, compared as instants. When either side is not a strict
 * instant the answer falls back to the string compare such rows always had.
 */
export function isoInstantAtOrBefore(value: string, clock: string): boolean {
  const at = isoInstantToEpochNanos(value);
  const now = isoInstantToEpochNanos(clock);
  return at !== null && now !== null ? at <= now : value <= clock;
}
