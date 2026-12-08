// Unit contract for the canonical hashed-timestamp helper and the two mappers that must emit it.
//
// canonicalReceiptTimestamp is exported from @serai/core (the barrel re-exports receipt.js) and is
// the single encoding the receipt hash is defined over, so its edges are a public contract, not an
// implementation detail: what it canonicalises, what it refuses to touch, and — above all — that it
// never GUESSES. A zone-less string would be read in the machine's local zone, so the same durable
// bytes would hash differently on two hosts; a date-only string would be promoted to a midnight
// instant the writer never named. Both are refused, and refusal means "returned unchanged" so the
// hash check fails closed instead of inventing a time.
import { describe, expect, it } from "vitest";

import { canonicalReceiptTimestamp, canonicalReceiptTimestamps } from "../src/receipt.js";
import { mapVersionRow } from "../src/supabase/repositories/versioning.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import type { ToolCallReceipt } from "../src/types.js";

describe("canonicalReceiptTimestamp", () => {
  describe("canonicalises a full date + full time + explicit zone", () => {
    it.each([
      ["already canonical", "2026-09-20T21:33:43.666Z", "2026-09-20T21:33:43.666Z"],
      ["a zero fraction is kept at three digits", "2026-09-20T21:33:43.000Z", "2026-09-20T21:33:43.000Z"],
      ["PostgREST offset form", "2026-09-20T21:33:43.666+00:00", "2026-09-20T21:33:43.666Z"],
      ["PostgREST drops the fraction at .000", "2026-09-20T21:33:43+00:00", "2026-09-20T21:33:43.000Z"],
      ["PostgREST trims a trailing zero", "2026-09-20T21:33:43.12+00:00", "2026-09-20T21:33:43.120Z"],
      ["microseconds TRUNCATE to the stored millisecond", "2026-09-20T21:33:43.666789+00:00", "2026-09-20T21:33:43.666Z"],
      ["a fraction never ROUNDS up", "2026-09-20T21:33:43.6669+00:00", "2026-09-20T21:33:43.666Z"],
      ["nine fractional digits still truncate", "2026-09-20T21:33:43.999999999Z", "2026-09-20T21:33:43.999Z"],
      ["the PostgreSQL space separator", "2026-09-20 21:33:43.666+00", "2026-09-20T21:33:43.666Z"],
      ["an hour-only zone", "2026-09-20T21:33:43.666+00", "2026-09-20T21:33:43.666Z"],
      ["a compact +hhmm zone", "2026-09-20T23:33:43.666+0300", "2026-09-20T20:33:43.666Z"],
      ["a colon +hh:mm zone", "2026-09-20T23:33:43.666+03:00", "2026-09-20T20:33:43.666Z"],
      ["a positive offset crossing back over a date boundary", "2026-09-21T01:33:43.666+03:00", "2026-09-20T22:33:43.666Z"],
      ["a half-hour negative offset crossing forward", "2026-09-20T23:33:43.666-05:30", "2026-09-21T05:03:43.666Z"],
      ["a negative offset", "2026-09-20T16:33:43.666-05:00", "2026-09-20T21:33:43.666Z"],
      ["a leap day", "2028-02-29T00:00:00.000Z", "2028-02-29T00:00:00.000Z"]
    ])("%s", (_label, input, expected) => {
      expect(canonicalReceiptTimestamp(input)).toBe(expected);
    });

    it("always lands on the exact same instant it was given", () => {
      for (const input of [
        "2026-09-20T21:33:43.666+00:00",
        "2026-09-20T21:33:43.12+00:00",
        "2026-09-20 21:33:43.666+00",
        "2026-09-20T23:33:43.666+0300"
      ]) {
        expect(Date.parse(canonicalReceiptTimestamp(input))).toBe(Date.parse(input));
      }
    });
  });

  describe("returns the input UNCHANGED rather than guessing an instant", () => {
    it.each([
      // No zone: `Date` would read this in the MACHINE's local zone, so identical durable bytes
      // would hash to different digests on two hosts. This is the whole reason for the grammar.
      ["a zone-less timestamp", "2026-09-20T21:33:43"],
      ["a zone-less timestamp with a fraction", "2026-09-20T21:33:43.666"],
      ["a zone-less space form", "2026-09-20 21:33:43.666"],
      // Date-only would be silently promoted to midnight UTC — an instant nobody named.
      ["a date-only string", "2026-09-20"],
      ["a date and hour only", "2026-09-20T21"],
      ["a date, hour and minute only", "2026-09-20T21:33Z"],
      ["an empty string", ""],
      ["obvious junk", "not-a-timestamp"],
      ["the literal Invalid Date", "Invalid Date"],
      ["an epoch-millisecond string", "1790000023666"],
      // Out-of-range calendar parts. `Date` NORMALISES several of these rather than rejecting
      // them (hour 24 rolls to the next day, February 30 rolls into March), which would move a
      // hashed instant silently.
      ["month 13", "2026-13-01T00:00:00.000Z"],
      ["month 00", "2026-00-01T00:00:00.000Z"],
      ["day 00", "2026-09-00T00:00:00.000Z"],
      ["day 32", "2026-09-32T00:00:00.000Z"],
      ["February 30", "2026-02-30T00:00:00.000Z"],
      ["February 29 in a non-leap year", "2026-02-29T00:00:00.000Z"],
      ["hour 24", "2026-09-20T24:00:00.000Z"],
      ["minute 60", "2026-09-20T21:60:00.000Z"],
      ["second 60", "2026-09-20T21:33:60.000Z"],
      ["a 99-hour zone offset", "2026-09-20T21:33:43.000+99:00"],
      ["a 99-minute zone offset", "2026-09-20T21:33:43.000+00:99"],
      // A five-digit year cannot round-trip through the canonical 24-character rendering.
      ["a five-digit year", "12026-09-20T21:33:43.666Z"],
      ["a lowercase zone designator", "2026-09-20T21:33:43.666z"],
      ["leading whitespace", " 2026-09-20T21:33:43.666Z"],
      ["trailing whitespace", "2026-09-20T21:33:43.666Z "]
    ])("%s", (_label, input) => {
      expect(canonicalReceiptTimestamp(input)).toBe(input);
    });

    // The zone colon belongs to the minutes. An offset that stops at the colon names no zone, so it is
    // left alone, while every complete spelling of the same offset still canonicalises.
    it.each([
      ["a positive hour offset that stops at the colon", "2026-09-20T23:33:43.666+03:"],
      ["a negative hour offset that stops at the colon", "2026-09-20T23:33:43.666-03:"],
      ["a zero offset that stops at the colon", "2026-09-20T21:33:43+00:"],
      ["the space form stopping at the colon", "2026-09-20 23:33:43.666+03:"],
      ["a colon and one minute digit", "2026-09-20T23:33:43.666+03:0"],
      ["a doubled colon", "2026-09-20T23:33:43.666+03::00"],
      ["a colon and three minute digits", "2026-09-20T23:33:43.666+03:000"],
      ["one compact minute digit", "2026-09-20T23:33:43.666+030"],
      ["a colon with no hour", "2026-09-20T23:33:43.666+:00"]
    ])("%s", (_label, input) => {
      expect(canonicalReceiptTimestamp(input)).toBe(input);
    });

    it.each([
      ["+03", "2026-09-20T23:33:43.666+03", "2026-09-20T20:33:43.666Z"],
      ["+0300", "2026-09-20T23:33:43.666+0300", "2026-09-20T20:33:43.666Z"],
      ["+03:00", "2026-09-20T23:33:43.666+03:00", "2026-09-20T20:33:43.666Z"],
      ["-03", "2026-09-20T23:33:43.666-03", "2026-09-21T02:33:43.666Z"],
      ["-0300", "2026-09-20T23:33:43.666-0300", "2026-09-21T02:33:43.666Z"],
      ["-03:00", "2026-09-20T23:33:43.666-03:00", "2026-09-21T02:33:43.666Z"],
      ["-03:30", "2026-09-20T23:33:43.666-03:30", "2026-09-21T03:03:43.666Z"]
    ])("still canonicalises the complete offset %s", (_label, input, expected) => {
      expect(canonicalReceiptTimestamp(input)).toBe(expected);
    });

    it("returns undefined for undefined, so an absent completedAt stays absent", () => {
      expect(canonicalReceiptTimestamp(undefined)).toBeUndefined();
    });

    // The signature accepts `string` or `string | undefined` only. Hydration reaches it through
    // `String(row.x)` (always a string) and `getRowString` (`string | undefined`), so a null or a
    // number can only arrive by escaping a typed boundary. It must still never throw.
    it.each([
      ["null", null],
      ["a number", 1790000023666],
      ["an object", { toISOString: () => "2026-09-20T21:33:43.666Z" }],
      ["an array", []],
      ["a boolean", true]
    ])("passes %s straight through without throwing", (_label, input) => {
      expect(() => canonicalReceiptTimestamp(input as unknown as string)).not.toThrow();
      expect(canonicalReceiptTimestamp(input as unknown as string)).toBe(input as unknown as string);
    });
  });

  it("is idempotent: canonicalising a canonical value changes nothing", () => {
    for (const input of ["2026-09-20T21:33:43.666+00:00", "2026-09-20 21:33:43.12+00", "2026-09-20T23:33:43.666+0300"]) {
      const once = canonicalReceiptTimestamp(input);
      expect(canonicalReceiptTimestamp(once)).toBe(once);
    }
  });
});

describe("canonicalReceiptTimestamps", () => {
  const base = {
    startedAt: "2026-09-20T21:33:43.666Z",
    completedAt: "2026-09-20T21:33:44.000Z",
    id: "receipt-under-test"
  };

  it("returns the SAME object identity when nothing needs rewriting", () => {
    const receipt = { ...base };
    // The hot path (hashReceipt on every write and every verification) relies on this: an
    // already-canonical receipt must not be reallocated.
    expect(canonicalReceiptTimestamps(receipt)).toBe(receipt);
  });

  it("returns the same object identity when neither field can be canonicalised", () => {
    const receipt = { ...base, startedAt: "not-a-timestamp", completedAt: "2026-09-20" };
    expect(canonicalReceiptTimestamps(receipt)).toBe(receipt);
  });

  it("rewrites into a copy and leaves the caller's object untouched", () => {
    const receipt = { ...base, startedAt: "2026-09-20T23:33:43.666+02:00", completedAt: "2026-09-20T21:34:00+00:00" };
    const canonical = canonicalReceiptTimestamps(receipt);

    expect(canonical).not.toBe(receipt);
    expect(canonical.startedAt).toBe("2026-09-20T21:33:43.666Z");
    expect(canonical.completedAt).toBe("2026-09-20T21:34:00.000Z");
    expect(canonical.id).toBe("receipt-under-test");
    expect(receipt.startedAt).toBe("2026-09-20T23:33:43.666+02:00");
  });

  it("canonicalises startedAt without inventing a completedAt", () => {
    const receipt: Pick<ToolCallReceipt, "startedAt" | "completedAt"> = {
      startedAt: "2026-09-20T21:33:43.666+00:00"
    };
    const canonical = canonicalReceiptTimestamps(receipt);

    expect(canonical.startedAt).toBe("2026-09-20T21:33:43.666Z");
    expect(canonical.completedAt).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(canonical, "completedAt")).toBe(false);
  });

  it("canonicalises a completedAt while leaving an unparseable startedAt alone", () => {
    const canonical = canonicalReceiptTimestamps({ startedAt: "2026-09-20", completedAt: "2026-09-20T21:34:00+00:00" });

    expect(canonical.startedAt).toBe("2026-09-20");
    expect(canonical.completedAt).toBe("2026-09-20T21:34:00.000Z");
  });
});

describe("mapVersionRow createdAt", () => {
  function versionRow(createdAt: string): DbRecord {
    return {
      id: "00000000-0000-4000-8000-0000000000v1",
      workspace_id: "00000000-0000-4000-8000-0000000000w1",
      project_id: "00000000-0000-4000-8000-0000000000p1",
      scope: "project",
      resource_kind: "tool",
      resource_id: "00000000-0000-4000-8000-0000000000t1",
      resource_name: "hub.evaluate_skill_forge",
      version: 2,
      operation: "update",
      status: "active",
      actor_id: "00000000-0000-4000-8000-0000000000a1",
      parent_version_id: null,
      source_receipt_ids: [],
      content_hash: "c".repeat(64),
      previous_content_hash: null,
      snapshot: { name: "hub.evaluate_skill_forge" },
      change_summary: "Reconcile native tool fields.",
      created_at: createdAt
    };
  }

  // resource_versions.created_at is a timestamptz, and tool-catalog reconcile recovery compares a
  // hydrated version row byte-for-byte (stableJson) against a versionCreatedAt captured in receipt
  // JSONB as canonical ISO-Z. PostgREST's rendering therefore has to be undone at the mapper.
  it.each([
    ["the PostgREST offset form", "2026-09-20T21:33:43.666+00:00", "2026-09-20T21:33:43.666Z"],
    ["a fraction PostgREST dropped", "2026-09-20T21:33:43+00:00", "2026-09-20T21:33:43.000Z"],
    ["a trailing zero PostgREST trimmed", "2026-09-20T21:33:43.12+00:00", "2026-09-20T21:33:43.120Z"]
  ])("hydrates %s canonically", (_label, stored, expected) => {
    expect(mapVersionRow(versionRow(stored)).createdAt).toBe(expected);
  });

  it("leaves a value it cannot canonicalise untouched rather than inventing one", () => {
    expect(mapVersionRow(versionRow("not-a-timestamp")).createdAt).toBe("not-a-timestamp");
  });

  it("still carries the rest of the row through unchanged", () => {
    const version = mapVersionRow(versionRow("2026-09-20T21:33:43.666+00:00"));
    expect(version).toMatchObject({
      resourceKind: "tool",
      resourceName: "hub.evaluate_skill_forge",
      version: 2,
      operation: "update",
      scope: "project",
      contentHash: "c".repeat(64)
    });
  });
});
