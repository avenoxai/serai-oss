import { describe, expect, it } from "vitest";
import { canonicalCandidateHash, resolveCandidateDescriptor, type CandidateDescriptor } from "../src/candidate.js";

function descriptor(overrideValues: Record<string, unknown>): CandidateDescriptor {
  return resolveCandidateDescriptor({
    tuningVersion: "fixture-tuning-v1",
    overrideValues,
    codeVersion: "fixture-code-v1"
  });
}

describe("CandidateDescriptor canonical identity", () => {
  it("is invariant to top-level key order", () => {
    expect(canonicalCandidateHash(descriptor({ alpha: 1, beta: 2 }))).toBe(
      canonicalCandidateHash(descriptor({ beta: 2, alpha: 1 }))
    );
  });

  it("is invariant to nested object key order without reordering arrays", () => {
    const first = descriptor({ outer: { alpha: 1, beta: { left: true, right: false } }, order: ["a", "b"] });
    const reordered = descriptor({ order: ["a", "b"], outer: { beta: { right: false, left: true }, alpha: 1 } });
    const changedArray = descriptor({ order: ["b", "a"], outer: { beta: { right: false, left: true }, alpha: 1 } });

    expect(canonicalCandidateHash(reordered)).toBe(canonicalCandidateHash(first));
    expect(canonicalCandidateHash(changedArray)).not.toBe(canonicalCandidateHash(first));
  });

  it("normalizes equivalent numeric forms", () => {
    expect(canonicalCandidateHash(descriptor({ whole: 1e3, zero: -0 }))).toBe(
      canonicalCandidateHash(descriptor({ whole: 1000.0, zero: 0 }))
    );
  });

  it.each([
    ["override value", descriptor({ enabled: true }), descriptor({ enabled: false })],
    ["tuning version", { ...descriptor({ enabled: true }), tuningVersion: "fixture-tuning-v2" }, descriptor({ enabled: true })],
    ["code version", { ...descriptor({ enabled: true }), codeVersion: "fixture-code-v2" }, descriptor({ enabled: true })]
  ])("changes when the %s changes", (_label, first, second) => {
    expect(canonicalCandidateHash(first)).not.toBe(canonicalCandidateHash(second));
  });

  it("pins the canonical hash for an obvious fake fixture", () => {
    const resolved = resolveCandidateDescriptor({
      tuningVersion: "fixture-tuning-v1",
      overrideValues: {
        "retrieval.fixtureBoost": 12.5,
        "retrieval.fixtureEnabled": true,
        nested: { labels: ["alpha", "beta"], limit: 3 }
      },
      codeVersion: "fixture-code-v1"
    });

    expect(resolved.overrideHash).toBe("e38868d42965160787230dc1baacfb68bf36896b52b09b92a68c628c2758001a");
    expect(resolved.candidateHash).toBe("ba5cd2bbc49206f20f362a6c438747c67a30322b409ae556ea5a424e2f8cb015");
    expect(canonicalCandidateHash(resolved)).toBe(resolved.candidateHash);
  });

  it("rejects non-JSON numeric values instead of hashing them as null", () => {
    expect(() => descriptor({ weight: Number.NaN })).toThrow(/non-finite number at \$\.weight/);
  });
});
