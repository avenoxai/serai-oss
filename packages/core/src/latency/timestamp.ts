const LATENCY_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/u;

const MICROSECONDS_PER_MILLISECOND = 1_000n;
const MICROSECONDS_PER_MINUTE = 60_000_000n;
const MIN_UTC_MICROSECONDS = -62_135_596_800_000_000n;
const MAX_UTC_MICROSECONDS = 253_402_300_799_999_999n;

export const LATENCY_TIMESTAMP_CONTRACT =
  "YYYY-MM-DDTHH:mm:ss[.ffffff] followed by uppercase Z or a signed HH:MM offset";

export interface ParsedLatencyTimestamp {
  /** Exact PostgreSQL-compatible absolute-instant key at microsecond precision. */
  epochMicroseconds: bigint;
  /** UTC millisecond containing the instant, floored like PostgreSQL date_trunc. */
  epochMilliseconds: number;
  /** UTC-millisecond representation used by the versioned semantic hash contract. */
  utcMilliseconds: string;
}

function invalidLatencyTimestamp(value: unknown): Error {
  return new Error(
    `Latency timestamp must match ${LATENCY_TIMESTAMP_CONTRACT}: ${String(value)}.`
  );
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function floorDivide(dividend: bigint, divisor: bigint): bigint {
  const quotient = dividend / divisor;
  return dividend < 0n && dividend % divisor !== 0n ? quotient - 1n : quotient;
}

function epochMillisecondsFor(epochMicroseconds: bigint): number {
  const epochMilliseconds = Number(floorDivide(epochMicroseconds, MICROSECONDS_PER_MILLISECOND));
  if (!Number.isSafeInteger(epochMilliseconds)) throw invalidLatencyTimestamp(epochMicroseconds);
  return epochMilliseconds;
}

function utcEpochMilliseconds(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): number {
  // Date.UTC treats years 0 through 99 as 1900 through 1999. Setting the UTC full year on an
  // existing epoch Date avoids that legacy branch while remaining independent of process TZ.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
}

/**
 * Parse the strict latency timestamp contract without Date.parse or process-local timezone state.
 *
 * The admitted grammar is deliberately narrower than PostgreSQL's free-form timestamp input:
 * explicit timezone, valid proleptic-Gregorian year 0001..9999, and at most PostgreSQL's six
 * stored fractional digits. PostgreSQL accepts additional fractional digits by rounding them;
 * this boundary rejects those inputs instead of silently choosing a different instant.
 */
export function parseLatencyTimestamp(value: string): ParsedLatencyTimestamp {
  if (typeof value !== "string") throw invalidLatencyTimestamp(value);
  const match = LATENCY_TIMESTAMP_PATTERN.exec(value);
  if (!match) throw invalidLatencyTimestamp(value);

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  const zone = match[8]!;
  const offsetSign = match[9];
  const offsetHour = Number(match[10] ?? 0);
  const offsetMinute = Number(match[11] ?? 0);

  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetMinute > 59 ||
    offsetHour > 15
  ) {
    throw invalidLatencyTimestamp(value);
  }

  const localMilliseconds = utcEpochMilliseconds(year, month, day, hour, minute, second);
  if (!Number.isSafeInteger(localMilliseconds)) throw invalidLatencyTimestamp(value);

  const fractionMicroseconds = BigInt(fraction.padEnd(6, "0") || "0");
  const signedOffsetMinutes = zone === "Z"
    ? 0
    : (offsetSign === "+" ? 1 : -1) * (offsetHour * 60 + offsetMinute);
  const epochMicroseconds = BigInt(localMilliseconds) * MICROSECONDS_PER_MILLISECOND
    + fractionMicroseconds
    - BigInt(signedOffsetMinutes) * MICROSECONDS_PER_MINUTE;

  // Keep the public contract inside its four-digit UTC rendering range. PostgreSQL supports a
  // wider era, but accepting a local boundary whose offset crosses into BC or year 10000 would
  // make the documented canonical representation ambiguous across runtimes.
  if (epochMicroseconds < MIN_UTC_MICROSECONDS || epochMicroseconds > MAX_UTC_MICROSECONDS) {
    throw invalidLatencyTimestamp(value);
  }

  const epochMilliseconds = epochMillisecondsFor(epochMicroseconds);
  return {
    epochMicroseconds,
    epochMilliseconds,
    utcMilliseconds: new Date(epochMilliseconds).toISOString()
  };
}

export function assertLatencyTimestamp(value: string): void {
  parseLatencyTimestamp(value);
}

export function latencyTimestampOrderKey(value: string): bigint {
  return parseLatencyTimestamp(value).epochMicroseconds;
}

export function latencyTimestampUtcMilliseconds(value: string): string {
  return parseLatencyTimestamp(value).utcMilliseconds;
}

/** Format an admitted absolute instant without discarding its sub-millisecond precision. */
export function formatLatencyTimestampUtc(epochMicroseconds: bigint): string {
  if (epochMicroseconds < MIN_UTC_MICROSECONDS || epochMicroseconds > MAX_UTC_MICROSECONDS) {
    throw invalidLatencyTimestamp(epochMicroseconds);
  }
  const epochMilliseconds = epochMillisecondsFor(epochMicroseconds);
  const base = new Date(epochMilliseconds).toISOString();
  const microsecondsWithinMillisecond =
    epochMicroseconds - BigInt(epochMilliseconds) * MICROSECONDS_PER_MILLISECOND;
  return microsecondsWithinMillisecond === 0n
    ? base
    : `${base.slice(0, -1)}${microsecondsWithinMillisecond.toString().padStart(3, "0")}Z`;
}
