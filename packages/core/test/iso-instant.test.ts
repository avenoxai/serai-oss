import { describe, expect, it } from "vitest";

import {
  compareIsoInstants,
  daysInMonth,
  isIsoInstant,
  isLeapYear,
  isoInstantAtOrBefore,
  isoInstantToEpochMs,
  isoInstantToEpochNanos,
  parseIsoInstant
} from "../src/iso-instant.js";

describe("isLeapYear", () => {
  it.each([
    [2024, true],
    [2026, false],
    [2000, true],
    [1900, false],
    [2100, false],
    [2400, true]
  ])("classifies %i as leap=%s under the proleptic Gregorian rule", (year, expected) => {
    expect(isLeapYear(year)).toBe(expected);
  });
});

describe("daysInMonth", () => {
  it.each([
    [2026, 1, 31],
    [2026, 2, 28],
    [2024, 2, 29],
    [1900, 2, 28],
    [2000, 2, 29],
    [2026, 4, 30],
    [2026, 12, 31]
  ])("reports %i-%i as %i days", (year, month, expected) => {
    expect(daysInMonth(year, month)).toBe(expected);
  });

  it.each([0, 13, -1, 99])("returns 0 for out-of-range month %i", (month) => {
    expect(daysInMonth(2026, month)).toBe(0);
  });
});

describe("parseIsoInstant — accepted grammar", () => {
  it.each([
    ["2026-06-11T19:14:45Z", Date.UTC(2026, 5, 11, 19, 14, 45)],
    ["2026-06-11T19:14:45.3Z", Date.UTC(2026, 5, 11, 19, 14, 45) + 300],
    ["2026-06-11T19:14:45.123Z", Date.UTC(2026, 5, 11, 19, 14, 45) + 123],
    ["2026-06-11T19:14:45.123456789Z", Date.UTC(2026, 5, 11, 19, 14, 45) + 123],
    ["2026-06-11T19:14Z", Date.UTC(2026, 5, 11, 19, 14, 0)],
    ["2026-06-11t19:14:45z", Date.UTC(2026, 5, 11, 19, 14, 45)],
    ["2026-06-11T19:14:45+00:00", Date.UTC(2026, 5, 11, 19, 14, 45)],
    ["2026-06-11T22:14:45+03:00", Date.UTC(2026, 5, 11, 19, 14, 45)],
    ["2026-06-11T14:14:45-05:00", Date.UTC(2026, 5, 11, 19, 14, 45)],
    ["2026-06-11T22:14:45+0300", Date.UTC(2026, 5, 11, 19, 14, 45)],
    ["2026-06-11T19:44:45+00:30", Date.UTC(2026, 5, 11, 19, 14, 45)],
    ["2026-06-11T05:44:45-13:30", Date.UTC(2026, 5, 11, 19, 14, 45)]
  ])("accepts %s at epochMs %i", (value, expectedMs) => {
    const parsed = parseIsoInstant(value);
    expect(parsed).not.toBeNull();
    expect(parsed!.epochMs).toBe(expectedMs);
    expect(isIsoInstant(value)).toBe(true);
    expect(isoInstantToEpochMs(value)).toBe(expectedMs);
  });

  it.each([
    "2024-02-29T00:00:00Z",
    "2000-02-29T00:00:00Z",
    "2026-12-31T23:59:59.999Z",
    "2026-01-01T00:00:00Z",
    "0001-01-01T00:00:00Z",
    "9999-12-31T23:59:59.999999999Z"
  ])("accepts boundary instant %s", (value) => {
    expect(isIsoInstant(value)).toBe(true);
  });

  it("preserves the calendar fields exactly as written", () => {
    expect(parseIsoInstant("2026-06-11T22:14:45.5+03:00")).toMatchObject({
      year: 2026,
      month: 6,
      day: 11,
      hour: 22,
      minute: 14,
      second: 45,
      fractionNanos: 500_000_000,
      offsetMinutes: 180,
      utcDesignator: false
    });
  });

  it("reports a Z designator and a zero numeric offset distinctly", () => {
    expect(parseIsoInstant("2026-06-11T19:14:45Z")).toMatchObject({ utcDesignator: true, offsetMinutes: 0 });
    expect(parseIsoInstant("2026-06-11T19:14:45+00:00")).toMatchObject({ utcDesignator: false, offsetMinutes: 0 });
  });

  it("keeps years 0-99 four-digit rather than mapping them into the 1900s", () => {
    // Date.UTC(26, …) would land in 1926; the field-wise construction must not.
    expect(parseIsoInstant("0026-06-11T00:00:00Z")!.year).toBe(26);
    expect(new Date(parseIsoInstant("0026-06-11T00:00:00Z")!.epochMs).getUTCFullYear()).toBe(26);
  });
});

describe("parseIsoInstant — calendar-impossible instants (the D14 contract)", () => {
  it.each([
    ["month 13", "2026-13-01T00:00:00Z"],
    ["month 00", "2026-00-01T00:00:00Z"],
    ["February 30", "2026-02-30T00:00:00Z"],
    ["February 31", "2026-02-31T00:00:00Z"],
    ["February 29 in a common year", "2026-02-29T00:00:00Z"],
    ["February 29 in a century non-leap year", "1900-02-29T00:00:00Z"],
    ["April 31", "2026-04-31T00:00:00Z"],
    ["June 31", "2026-06-31T00:00:00Z"],
    ["September 31", "2026-09-31T00:00:00Z"],
    ["November 31", "2026-11-31T00:00:00Z"],
    ["day 00", "2026-06-00T00:00:00Z"],
    ["day 32", "2026-01-32T00:00:00Z"],
    ["hour 24", "2026-06-11T24:00:00Z"],
    ["hour 25", "2026-06-11T25:00:00Z"],
    ["minute 60", "2026-06-11T19:60:00Z"],
    ["second 60 (leap second)", "2026-06-11T19:14:60Z"],
    ["offset hour 99", "2026-06-11T19:14:45+99:99"],
    ["offset minute 60", "2026-06-11T19:14:45+03:60"],
    ["offset hour 24", "2026-06-11T19:14:45-24:00"]
  ])("rejects %s (%s) that Date.parse would normalize or clamp", (_label, value) => {
    expect(parseIsoInstant(value)).toBeNull();
    expect(isIsoInstant(value)).toBe(false);
    expect(isoInstantToEpochMs(value)).toBeNull();
    expect(isoInstantToEpochNanos(value)).toBeNull();
  });

  it("proves the regression: February 30 is not silently relocated to March", () => {
    // Date.parse normalizes this to 2026-03-02 instead of failing — that is the defect this
    // module exists to close.
    expect(Number.isNaN(Date.parse("2026-02-30T00:00:00Z"))).toBe(false);
    expect(new Date(Date.parse("2026-02-30T00:00:00Z")).getUTCMonth()).toBe(2);
    expect(parseIsoInstant("2026-02-30T00:00:00Z")).toBeNull();
  });

  it("accepts February 29 in a leap year and rejects it in the adjacent common years", () => {
    expect(isIsoInstant("2024-02-29T00:00:00Z")).toBe(true);
    expect(isIsoInstant("2023-02-29T00:00:00Z")).toBe(false);
    expect(isIsoInstant("2025-02-29T00:00:00Z")).toBe(false);
  });
});

describe("parseIsoInstant — malformed and unzoned input", () => {
  it.each([
    ["no zone designator", "2026-06-11T19:14:45"],
    ["date only", "2026-06-11"],
    ["space instead of T", "2026-06-11 19:14:45Z"],
    ["junk character in the fraction", "2026-06-11T19:14:45.3NZ"],
    ["ten fractional digits", "2026-06-11T19:14:45.1234567890Z"],
    ["empty fraction", "2026-06-11T19:14:45.Z"],
    ["two-digit year", "26-06-11T19:14:45Z"],
    ["trailing whitespace", "2026-06-11T19:14:45Z "],
    ["leading whitespace", " 2026-06-11T19:14:45Z"],
    ["named zone", "2026-06-11T19:14:45UTC"],
    ["fraction without seconds", "2026-06-11T19:14.5Z"],
    ["empty string", ""],
    ["free text", "not-a-timestamp"]
  ])("rejects %s (%s)", (_label, value) => {
    expect(parseIsoInstant(value)).toBeNull();
  });

  it.each([
    ["number", 1_780_000_000_000],
    ["Date object", new Date("2026-06-11T19:14:45Z")],
    ["null", null],
    ["undefined", undefined],
    ["object", { at: "2026-06-11T19:14:45Z" }],
    ["array", ["2026-06-11T19:14:45Z"]]
  ])("rejects non-string operand of type %s", (_label, value) => {
    expect(parseIsoInstant(value)).toBeNull();
    expect(isIsoInstant(value)).toBe(false);
  });
});

describe("parseIsoInstant — exact sub-millisecond ordering", () => {
  it("keeps .000500Z strictly after .000400Z instead of collapsing both onto ms 0", () => {
    const older = parseIsoInstant("2026-06-11T19:14:45.000400Z")!;
    const newer = parseIsoInstant("2026-06-11T19:14:45.000500Z")!;

    // Date.parse — and therefore epochMs — cannot tell these apart.
    expect(older.epochMs).toBe(newer.epochMs);
    // epochNanos can, and that is the ordering key callers must use.
    expect(newer.epochNanos > older.epochNanos).toBe(true);
    expect(newer.epochNanos - older.epochNanos).toBe(100_000n);
  });

  it.each([
    ["2026-06-11T19:14:45Z", 0],
    ["2026-06-11T19:14:45.1Z", 100_000_000],
    ["2026-06-11T19:14:45.001Z", 1_000_000],
    ["2026-06-11T19:14:45.000001Z", 1_000],
    ["2026-06-11T19:14:45.000000001Z", 1],
    ["2026-06-11T19:14:45.999999999Z", 999_999_999]
  ])("expands the fraction of %s to %i ns", (value, expected) => {
    expect(parseIsoInstant(value)!.fractionNanos).toBe(expected);
  });

  it("floors epochMs rather than rounding sub-millisecond digits up", () => {
    const base = Date.UTC(2026, 5, 11, 19, 14, 45);
    expect(parseIsoInstant("2026-06-11T19:14:45.000999Z")!.epochMs).toBe(base);
    expect(parseIsoInstant("2026-06-11T19:14:45.999999Z")!.epochMs).toBe(base + 999);
  });

  it("folds the zone offset into epochNanos exactly, so mixed-zone operands stay comparable", () => {
    const utc = parseIsoInstant("2026-06-11T19:14:45.000500Z")!;
    const plus3 = parseIsoInstant("2026-06-11T22:14:45.000500+03:00")!;
    const minus5 = parseIsoInstant("2026-06-11T14:14:45.000500-05:00")!;

    expect(plus3.epochNanos).toBe(utc.epochNanos);
    expect(minus5.epochNanos).toBe(utc.epochNanos);
    expect(isoInstantToEpochNanos("2026-06-11T22:14:45.000400+03:00")! < utc.epochNanos).toBe(true);
  });

  it("agrees with Date.parse on millisecond-precision input across zones", () => {
    for (const value of [
      "2026-06-11T19:14:45.250Z",
      "2026-06-11T22:14:45.250+03:00",
      "2026-06-11T14:14:45.250-05:00",
      "1970-01-01T00:00:00.000Z",
      "1969-12-31T23:59:59.999Z"
    ]) {
      expect(isoInstantToEpochMs(value)).toBe(Date.parse(value));
    }
  });

  it("handles pre-epoch instants without sign errors", () => {
    const parsed = parseIsoInstant("1969-12-31T23:59:59.000500Z")!;
    expect(parsed.epochMs).toBe(-1_000);
    expect(parsed.epochNanos).toBe(-1_000_000_000n + 500_000n);
  });
});

describe("compareIsoInstants", () => {
  it.each([
    ["an offset row earlier than the Z row its string sorts after", "2026-01-01T02:00:00+03:00", "2026-01-01T00:30:00Z", -1],
    ["an offset row later than the Z row its string sorts before", "2025-12-31T23:00:00-03:00", "2026-01-01T00:30:00Z", 1],
    ["sub-millisecond fractions", "2026-01-01T00:00:00.000400Z", "2026-01-01T00:00:00.000500Z", -1],
    ["equal instants, by string", "2026-01-01T00:00:00Z", "2026-01-01T03:00:00+03:00", -1],
    ["the same string", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", 0],
    ["an instant against a value that is not one", "2099-01-01T00:00:00Z", "", -1],
    ["two values that are not instants, by string", "2026-06-01T00:00:00", "not-a-timestamp", -1]
  ])("orders %s", (_label, left, right, expected) => {
    expect(compareIsoInstants(left, right)).toBe(expected);
    expect(compareIsoInstants(right, left)).toBe(expected === 0 ? 0 : -expected);
  });

  it("is a total order: every permutation of a mixed set sorts to the same sequence", () => {
    const values = [
      "2026-01-01T02:00:00+03:00", "2026-01-01T00:30:00Z", "2025-12-31T23:00:00-03:00",
      "2026-01-01T00:30:00.000Z", "", "2026-06-01T00:00:00", "not-a-timestamp", "Dec 2099"
    ];
    const expected = [
      "2026-01-01T02:00:00+03:00", "2026-01-01T00:30:00.000Z", "2026-01-01T00:30:00Z", "2025-12-31T23:00:00-03:00",
      "", "2026-06-01T00:00:00", "Dec 2099", "not-a-timestamp"
    ];
    for (let rotation = 0; rotation < values.length; rotation += 1) {
      const rotated = [...values.slice(rotation), ...values.slice(0, rotation)];
      expect([...rotated].sort(compareIsoInstants)).toEqual(expected);
      expect([...rotated].reverse().sort(compareIsoInstants)).toEqual(expected);
    }
  });
});

describe("isoInstantAtOrBefore", () => {
  const CLOCK = "2026-07-05T12:00:00.000Z";

  it.each([
    ["an offset value whose instant has passed though its string sorts after the clock", "2026-07-05T14:30:00+03:00", true],
    ["an offset value still ahead though its string sorts before the clock", "2026-07-05T11:00:00-03:00", false],
    ["the clock itself in another spelling", "2026-07-05T15:00:00+03:00", true],
    ["one nanosecond after the clock", "2026-07-05T12:00:00.000000001Z", false],
    ["one nanosecond before the clock", "2026-07-05T11:59:59.999999999Z", true],
    // Not strict instants: the plain string compare decides.
    ["a zone-less value that sorts before the clock", "2026-07-05T11:00:00", true],
    ["a zone-less value that sorts after the clock", "2026-07-05T13:00:00", false],
    ["a month name", "Dec 1999", false],
    ["an empty value", "", true]
  ])("answers for %s", (_label, value, expected) => {
    expect(isoInstantAtOrBefore(value, CLOCK)).toBe(expected);
  });

  it("falls back to the string compare when the clock is not a strict instant", () => {
    // By instant 14:30+03:00 is 11:30Z; against a zone-less clock only the strings are compared.
    expect(isoInstantAtOrBefore("2026-07-05T14:30:00+03:00", "2026-07-05T12:00:00")).toBe(false);
    expect(isoInstantAtOrBefore("2026-07-05T11:00:00-03:00", "2026-07-05T12:00:00")).toBe(true);
  });
});

// A schedule's nextRunAt is written as a JS `toISOString()` value and read back from a timestamptz
// column through PostgREST, which serializes it as Postgres does: a numeric offset instead of `Z`
// (`+00:00` under a UTC session, the session's own offset otherwise), no fraction when the
// fraction is zero, and up to six fractional digits with trailing zeros trimmed. The due sweeps
// compare that string with a `toISOString()` clock through isoInstantAtOrBefore, so every such form
// has to be a strict instant; a form that fell back to the string compare would be mis-ordered.
describe("PostgREST timestamptz read-back forms", () => {
  const WRITTEN = "2026-10-07T09:30:00.000Z";
  const WRITTEN_NANOS = BigInt(Date.parse(WRITTEN)) * 1_000_000n;

  it.each([
    ["a UTC offset with no fraction", "2026-10-07T09:30:00+00:00", 0n],
    ["a UTC offset with milliseconds", "2026-10-07T09:30:00.123+00:00", 123_000_000n],
    ["a UTC offset with microseconds", "2026-10-07T09:30:00.123456+00:00", 123_456_000n],
    ["trailing zeros trimmed to one digit", "2026-10-07T09:30:00.5+00:00", 500_000_000n],
    ["trailing zeros trimmed to two digits", "2026-10-07T09:30:00.12+00:00", 120_000_000n],
    ["the smallest microsecond", "2026-10-07T09:30:00.000001+00:00", 1_000n],
    ["a positive session offset", "2026-10-07T12:30:00+03:00", 0n],
    ["a half-hour session offset with microseconds", "2026-10-07T15:00:00.123456+05:30", 123_456_000n],
    ["a negative session offset across the date line", "2026-10-06T23:30:00-10:00", 0n]
  ])("parses %s as the instant that was written", (_label, readBack, nanosAfterWritten) => {
    const parsed = parseIsoInstant(readBack);

    expect(parsed).not.toBeNull();
    expect(parsed!.utcDesignator).toBe(false);
    expect(parsed!.epochNanos).toBe(WRITTEN_NANOS + nanosAfterWritten);
    expect(isIsoInstant(readBack)).toBe(true);
    // The value keeps its place next to the Z form the hub wrote.
    expect(compareIsoInstants(readBack, WRITTEN)).toBe(nanosAfterWritten === 0n ? (readBack < WRITTEN ? -1 : 1) : 1);
  });

  it.each([
    // [label, nextRunAt as read back, clock as toISOString(), due]
    ["exactly at the clock, UTC offset", "2026-10-07T09:30:00+00:00", "2026-10-07T09:30:00.000Z", true],
    ["one millisecond before the clock", "2026-10-07T09:30:00+00:00", "2026-10-07T09:30:00.001Z", true],
    ["one millisecond after the clock", "2026-10-07T09:30:00+00:00", "2026-10-07T09:29:59.999Z", false],
    ["microseconds inside the clock's millisecond", "2026-10-07T09:30:00.000001+00:00", "2026-10-07T09:30:00.000Z", false],
    ["microseconds just under the clock", "2026-10-07T09:29:59.999999+00:00", "2026-10-07T09:30:00.000Z", true],
    ["a positive session offset that is already due", "2026-10-07T12:30:00+03:00", "2026-10-07T10:00:00.000Z", true],
    ["a negative session offset that is not due yet", "2026-10-07T04:30:00-05:00", "2026-10-07T09:00:00.000Z", false],
    ["an offset that moves the calendar day back", "2026-10-08T01:00:00+05:30", "2026-10-07T20:00:00.000Z", true]
  ])("decides due-ness by instant for %s", (_label, nextRunAt, clock, due) => {
    expect(parseIsoInstant(nextRunAt)).not.toBeNull();
    expect(parseIsoInstant(clock)).not.toBeNull();
    expect(isoInstantAtOrBefore(nextRunAt, clock)).toBe(due);
  });

  it("differs from the string compare exactly where the read-back form would be mis-ordered", () => {
    // Each pair is one the fallback string compare gets wrong; the strict path must not use it.
    const pairs: Array<[nextRunAt: string, clock: string, due: boolean]> = [
      ["2026-10-07T09:30:00.000001+00:00", "2026-10-07T09:30:00.000Z", false],
      ["2026-10-07T12:30:00+03:00", "2026-10-07T10:00:00.000Z", true],
      ["2026-10-08T01:00:00+05:30", "2026-10-07T20:00:00.000Z", true]
    ];
    for (const [nextRunAt, clock, due] of pairs) {
      expect(nextRunAt <= clock).toBe(!due);
      expect(isoInstantAtOrBefore(nextRunAt, clock)).toBe(due);
    }
  });

  it("orders mixed written and read-back values by instant", () => {
    const sorted = [
      "2026-10-07T12:30:00.000002+03:00",
      "2026-10-07T09:30:00.000Z",
      "2026-10-07T09:30:00.000001+00:00",
      "2026-10-07T09:29:59.999999+00:00"
    ].sort(compareIsoInstants);

    expect(sorted).toEqual([
      "2026-10-07T09:29:59.999999+00:00",
      "2026-10-07T09:30:00.000Z",
      "2026-10-07T09:30:00.000001+00:00",
      "2026-10-07T12:30:00.000002+03:00"
    ]);
  });

  it.each([
    // Postgres' own text form, which PostgREST does not emit for a JSON timestamptz.
    ["a space separator and a short offset", "2026-10-07 09:30:00+00"],
    ["a short offset", "2026-10-07T09:30:00+00"],
    ["no zone at all (a timestamp, not a timestamptz)", "2026-10-07T09:30:00"],
    ["the infinity sentinel", "infinity"],
    ["the negative infinity sentinel", "-infinity"]
  ])("does not admit %s as a strict instant", (_label, value) => {
    expect(parseIsoInstant(value)).toBeNull();
  });

  it("keeps an infinite nextRunAt on the string fallback: never due, and always due when negative", () => {
    const clock = "2026-10-07T09:30:00.000Z";
    expect(isoInstantAtOrBefore("infinity", clock)).toBe(false);
    expect(isoInstantAtOrBefore("-infinity", clock)).toBe(true);
  });
});
