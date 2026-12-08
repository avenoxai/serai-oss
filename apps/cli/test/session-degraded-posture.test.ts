import { describe, expect, it } from "vitest";

import { attachSessionWritePosture } from "../src/handlers/session.js";

describe("session-start degraded write posture", () => {
  it.each([
    [["executionControl"], ["executionControl"]],
    [["receipts"], ["receipts"]],
    [["documents", "receipts", "executionControl", "receipts"], ["executionControl", "receipts"]]
  ])("surfaces writes-degraded only for impaired write facets: %j", (degradedFacets, expectedFacets) => {
    expect(attachSessionWritePosture({ decision: "allow" }, degradedFacets)).toEqual({
      decision: "allow",
      writePosture: {
        status: "writes-degraded",
        degradedFacets: expectedFacets,
        impact: "SessionStart decision=allow reflects hook policy, not backend write availability."
      }
    });
  });

  it.each<[string[]]>([
    [[]],
    [["documents"]],
    [["memory", "skills"]]
  ])(
    "preserves the clean session-start payload byte-for-byte for %j",
    (degradedFacets) => {
      const payload = {
        decision: "allow",
        reason: "No policy rule blocked this lifecycle event.",
        contextSnapshotId: "ctx_clean"
      };
      const before = JSON.stringify(payload);
      const result = attachSessionWritePosture(payload, degradedFacets);

      expect(result).toBe(payload);
      expect(JSON.stringify(result)).toBe(before);
      expect(result).not.toHaveProperty("writePosture");
    }
  );
});
