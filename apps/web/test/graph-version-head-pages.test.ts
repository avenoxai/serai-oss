import { describe, expect, it } from "vitest";
import {
  GraphVersionHeadMergeConflict,
  isGraphVersionHeadPageEnvelope,
  mergeGraphVersionHeads
} from "../lib/graph/version-head-pages";

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const complete = {
  resourceVersionHeads: { [`document:${U(1)}`]: U(2) },
  resourceVersionHeadsAuthority: {
    status: "complete", proof: "rls-visible-set", resourceScopeBindings: "current-target-rls", unprovenResourcesOmitted: false
  },
  resourceVersionHeadsContinuation: { status: "complete" }
};

describe("graph version-head page envelopes", () => {
  it("accepts a validated final page and rejects partial-without-cursor", () => {
    expect(isGraphVersionHeadPageEnvelope(complete)).toBe(true);
    expect(isGraphVersionHeadPageEnvelope({
      ...complete,
      resourceVersionHeadsAuthority: { ...complete.resourceVersionHeadsAuthority, status: "partial" },
      resourceVersionHeadsContinuation: { status: "incomplete" }
    })).toBe(false);
  });

  it("merges idempotent duplicates and rejects conflicting duplicate heads", () => {
    expect(mergeGraphVersionHeads(complete.resourceVersionHeads, complete.resourceVersionHeads)).toEqual(complete.resourceVersionHeads);
    expect(() => mergeGraphVersionHeads(complete.resourceVersionHeads, { [`document:${U(1)}`]: U(3) }))
      .toThrow(GraphVersionHeadMergeConflict);
  });

  it("rejects hidden-shaped keys, oversized pages and complete authority carrying a cursor", () => {
    expect(isGraphVersionHeadPageEnvelope({ ...complete, resourceVersionHeads: { "document:hidden": U(2) } })).toBe(false);
    const oversized = Object.fromEntries(Array.from({ length: 301 }, (_, i) => [`document:${U(i + 1)}`, U(i + 1000)]));
    expect(isGraphVersionHeadPageEnvelope({ ...complete, resourceVersionHeads: oversized })).toBe(false);
    expect(isGraphVersionHeadPageEnvelope({
      ...complete,
      resourceVersionHeadsContinuation: { status: "complete", nextCursor: "cursor-that-must-not-exist" }
    })).toBe(false);
  });
});
