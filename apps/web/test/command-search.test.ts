import { describe, expect, it } from "vitest";
import { DOC_SEARCH_MIN_CHARS, shouldRunDocSearch } from "../lib/command-search";

describe("shouldRunDocSearch", () => {
  it("never searches while the palette is closed", () => {
    expect(shouldRunDocSearch("hello", false)).toBe(false);
  });

  it("does not fire a remote search for empty or sub-minimum queries (incl. whitespace)", () => {
    expect(shouldRunDocSearch("", true)).toBe(false);
    expect(shouldRunDocSearch("a", true)).toBe(false);
    expect(shouldRunDocSearch("  a  ", true)).toBe(false);
  });

  it(`searches once the trimmed query reaches ${DOC_SEARCH_MIN_CHARS} chars`, () => {
    expect(shouldRunDocSearch("ab", true)).toBe(true);
    expect(shouldRunDocSearch("  abc ", true)).toBe(true);
  });

  it("keeps the minimum at a sane low bound (>=2)", () => {
    expect(DOC_SEARCH_MIN_CHARS).toBeGreaterThanOrEqual(2);
  });
});
