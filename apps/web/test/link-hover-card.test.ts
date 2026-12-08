import { describe, expect, it } from "vitest";
import {
  buildPreviewUrl,
  clampExcerpt,
  previewCacheKey
} from "../components/ui-bits/link-hover-card";

// Node-env, PURE helpers only. The LinkHoverCard component itself is hook- and
// Radix-bearing, so it is never instantiated here — we exercise the exported
// pure functions it is built on.

describe("buildPreviewUrl", () => {
  it("includes the scope querystring before the path param", () => {
    expect(buildPreviewUrl("workspaceId=ws&projectId=proj", "notes/a.md")).toBe(
      "/api/documents/preview?workspaceId=ws&projectId=proj&path=notes%2Fa.md"
    );
  });

  it("omits the leading & when scopeParams is empty", () => {
    expect(buildPreviewUrl("", "notes/a.md")).toBe("/api/documents/preview?path=notes%2Fa.md");
    // No stray "&" or "?&" — the querystring starts cleanly at path=.
    expect(buildPreviewUrl("", "a.md")).not.toContain("?&");
    expect(buildPreviewUrl("", "a.md")).not.toContain("&path");
  });

  it("URL-encodes slashes in the path", () => {
    expect(buildPreviewUrl("ws=1", "deep/nested/note.md")).toBe(
      "/api/documents/preview?ws=1&path=deep%2Fnested%2Fnote.md"
    );
  });

  it("URL-encodes spaces in the path (not as '+')", () => {
    const url = buildPreviewUrl("ws=1", "my notes/todo list.md");
    expect(url).toBe("/api/documents/preview?ws=1&path=my%20notes%2Ftodo%20list.md");
    expect(url).not.toContain("+");
    expect(url).not.toContain(" ");
  });

  it("encodes reserved/query characters so they cannot break out of the param", () => {
    const url = buildPreviewUrl("ws=1", "weird?name&kind=x#frag.md");
    // The only structural ? and & are the endpoint's own; the path's are escaped.
    expect(url).toBe(
      "/api/documents/preview?ws=1&path=weird%3Fname%26kind%3Dx%23frag.md"
    );
    expect(url.indexOf("?")).toBe(url.lastIndexOf("?"));
  });

  it.each([
    ["", "a.md", "/api/documents/preview?path=a.md"],
    ["x=1", "a.md", "/api/documents/preview?x=1&path=a.md"],
    ["x=1&y=2", "b c.md", "/api/documents/preview?x=1&y=2&path=b%20c.md"]
  ])("scope=%j path=%j -> %j", (scope, path, expected) => {
    expect(buildPreviewUrl(scope, path)).toBe(expected);
  });
});

describe("previewCacheKey", () => {
  it("is stable for the same inputs", () => {
    expect(previewCacheKey("ws=1", "a.md")).toBe(previewCacheKey("ws=1", "a.md"));
  });

  it("combines both scope and path into the key", () => {
    const key = previewCacheKey("workspaceId=ws&projectId=proj", "notes/a.md");
    expect(key).toContain("workspaceId=ws&projectId=proj");
    expect(key).toContain("notes/a.md");
  });

  it("uses a text-safe serialized tuple instead of control-byte separators", () => {
    const key = previewCacheKey("ws=1", "notes/a\u0000b.md");
    expect(key).toBe(JSON.stringify(["ws=1", "notes/a\u0000b.md"]));
    expect(key).not.toMatch(/[\x00-\x1F\x7F]/);
  });

  it("distinguishes the same path under different scopes", () => {
    expect(previewCacheKey("ws=1", "a.md")).not.toBe(previewCacheKey("ws=2", "a.md"));
  });

  it("distinguishes different paths under the same scope", () => {
    expect(previewCacheKey("ws=1", "a.md")).not.toBe(previewCacheKey("ws=1", "b.md"));
  });

  it("does not collide when a boundary char shifts between scope and path", () => {
    // "a" + "b c"  vs  "a b" + "c": a naive scope+path concat would tie at "ab c".
    // Tuple serialization keeps these distinct.
    expect(previewCacheKey("a", "b c")).not.toBe(previewCacheKey("a b", "c"));
  });

  it("handles empty scope distinctly from a populated one", () => {
    expect(previewCacheKey("", "a.md")).not.toBe(previewCacheKey("ws=1", "a.md"));
    expect(previewCacheKey("", "a.md")).toBe(previewCacheKey("", "a.md"));
  });
});

describe("clampExcerpt", () => {
  it("returns short text unchanged (trimmed)", () => {
    expect(clampExcerpt("  a short excerpt.  ")).toBe("a short excerpt.");
  });

  it("returns text exactly at the cap unchanged", () => {
    const exact = "x".repeat(10);
    expect(clampExcerpt(exact, 10)).toBe(exact);
  });

  it("clamps and appends an ellipsis past the cap", () => {
    const long = "word ".repeat(50).trim(); // 249 chars of words
    const out = clampExcerpt(long, 40);
    expect(out.endsWith("…")).toBe(true);
    // The ellipsis is the only character allowed past the cap.
    expect(out.length).toBeLessThanOrEqual(41);
  });

  it("trims on a word boundary when one is reasonably close to the cap", () => {
    const text = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
    const out = clampExcerpt(text, 30);
    expect(out.endsWith("…")).toBe(true);
    // No mid-word break: the body (sans ellipsis) ends on a full token.
    const body = out.slice(0, -1);
    expect(text.startsWith(body)).toBe(true);
    expect(body.endsWith(" ")).toBe(false);
  });

  it("hard-cuts a single long unbroken token (no space to break on)", () => {
    const blob = "z".repeat(100);
    const out = clampExcerpt(blob, 20);
    expect(out).toBe(`${"z".repeat(20)}…`);
  });

  it("handles empty input", () => {
    expect(clampExcerpt("")).toBe("");
    expect(clampExcerpt("   ")).toBe("");
  });
});
