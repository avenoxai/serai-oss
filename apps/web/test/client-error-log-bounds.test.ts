import { describe, expect, it } from "vitest";
import { describeClientError } from "../lib/client-error-log";

describe("describeClientError length bounds", () => {
  it("rejects oversized error name and digest strings", () => {
    const hugeName = "A".repeat(500);
    const hugeDigest = "B".repeat(500);
    const res = describeClientError({ name: hugeName, digest: hugeDigest });
    expect(res.name).toBeUndefined();
    expect(res.digest).toBeUndefined();
  });

  it("keeps a name and a digest of exactly 64 characters", () => {
    const name = "N".repeat(64);
    const digest = "d".repeat(64);
    expect(describeClientError({ name, digest })).toEqual({ name, digest });
  });

  it.each([
    ["a 65-character name", { name: "N".repeat(65), digest: "abc" }, { digest: "abc" }],
    ["a 65-character digest", { name: "Error", digest: "d".repeat(65) }, { name: "Error" }],
    ["an over-long name padded with a newline", { name: `${"N".repeat(64)}\n`, digest: "abc" }, { digest: "abc" }],
    ["an over-long digest padded with a newline", { name: "Error", digest: `${"d".repeat(64)}\n` }, { name: "Error" }]
  ])("drops %s and keeps the other field", (_label, error, expected) => {
    expect(describeClientError(error)).toEqual(expected);
  });
});
