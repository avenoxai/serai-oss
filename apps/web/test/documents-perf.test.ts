import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The markdown re-parse deferral is a perf change with no output difference — markdown-document.test.ts
// (51 cases) is the behavioral guard that the now-memoized MarkdownDocument still renders identically.
// These source guards pin the three optimizations so they can't be silently reverted.
const docsBrowser = readFileSync(
  fileURLToPath(new URL("../app/app/documents/documents-browser.tsx", import.meta.url)),
  "utf8"
);
const markdown = readFileSync(
  fileURLToPath(new URL("../components/ui-bits/markdown-document.tsx", import.meta.url)),
  "utf8"
);

describe("documents markdown re-parse deferral", () => {
  it("memoizes MarkdownDocument so unrelated parent renders don't re-run the pipeline", () => {
    expect(markdown).toContain("export const MarkdownDocument = memo(");
  });

  it("feeds the edit preview a deferred copy of the draft, not the live keystroke value", () => {
    expect(docsBrowser).toContain("const deferredDraftContent = useDeferredValue(draft.content)");
    expect(docsBrowser).toContain("<MarkdownDocument content={deferredDraftContent} />");
    // The read-mode reader still uses the stable detail content.
    expect(docsBrowser).toContain("content={detail.content}");
  });

  it("bounds the inline search dropdown payload to a handful of hits", () => {
    expect(docsBrowser).toContain("&q=${encodeURIComponent(query)}&maxItems=8");
  });
});
