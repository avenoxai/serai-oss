import { describe, expect, it } from "vitest";
import { parseNumericMap, parseSourceWeightOverrides } from "../src/cli-validators.js";

describe("parseNumericMap", () => {
  it.each(["docs", "docs=", "docs=   ", "docs=1=2", "docs=1=", "=1", "docs=NaN", "docs=Infinity"])(
    "rejects malformed numeric assignment %j",
    (value) => {
      expect(() => parseNumericMap(value)).toThrow(`Invalid numeric map item "${value.trim()}". Use key=value.`);
    }
  );

  it("preserves explicit zero, finite number syntax, whitespace and last-value-wins behavior", () => {
    expect(parseNumericMap("docs=0, memories = -1.5, tool=1e2, hex=0x10, docs=2"))
      .toEqual({ docs: 2, memories: -1.5, tool: 100, hex: 16 });
    expect(parseNumericMap("docs=0")).toEqual({ docs: 0 });
  });

  it("preserves omitted, empty and repeatable CSV inputs", () => {
    for (const value of [undefined, null, false, "", " , "]) expect(parseNumericMap(value)).toBeUndefined();
    expect(parseNumericMap(["docs=1.4, memories=1.2", "repo_code=0.6"]))
      .toEqual({ docs: 1.4, memories: 1.2, repo_code: 0.6 });
  });
});

describe("parseSourceWeightOverrides", () => {
  it.each(["docs", "docs=", "docs=1=2"])("rejects malformed source weights %j", (value) => {
    expect(() => parseSourceWeightOverrides(value)).toThrow(/Invalid numeric map item/);
  });

  it("keeps source allowlisting after numeric validation", () => {
    expect(parseSourceWeightOverrides("docs=1.4,memories=1.2,repo_code=0.6"))
      .toEqual({ docs: 1.4, memories: 1.2, repo_code: 0.6 });
    expect(() => parseSourceWeightOverrides("unknown=1")).toThrow(/Unknown retrieval source "unknown"/);
  });
});
