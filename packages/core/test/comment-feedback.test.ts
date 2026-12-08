import { describe, expect, it } from "vitest";
import { commentFeedbackFindingsFromEditInput } from "../src/comment-feedback.js";

describe("commentFeedbackFindingsFromEditInput", () => {
  it("does not treat unchanged Edit old_string comment debt as newly added", () => {
    const findings = commentFeedbackFindingsFromEditInput("Edit", {
      file_path: "packages/core/src/fleet-lanes.ts",
      old_string: [
        "// TODO: existing migration note",
        "export const value = 1;"
      ].join("\n"),
      new_string: [
        "// TODO: existing migration note",
        "export const value = 2;"
      ].join("\n")
    });

    expect(findings).toEqual([]);
  });

  it("reports only newly introduced comments in MultiEdit replacements", () => {
    const findings = commentFeedbackFindingsFromEditInput("MultiEdit", {
      file_path: "packages/core/src/fleet-lanes.ts",
      edits: [
        {
          old_string: "// TODO: existing review note\nexport const first = 1;",
          new_string: "// TODO: existing review note\nexport const first = 2;"
        },
        {
          old_string: "export const second = 1;",
          new_string: "// FIXME: remove temporary verifier bypass\nexport const second = 2;"
        }
      ]
    });

    expect(findings).toEqual([
      expect.objectContaining({
        filePath: "packages/core/src/fleet-lanes.ts",
        line: undefined,
        marker: "FIXME",
        snippet: expect.stringContaining("temporary verifier bypass")
      })
    ]);
  });

  it("does not report replacement-relative line numbers as file lines for Edit", () => {
    const findings = commentFeedbackFindingsFromEditInput("Edit", {
      file_path: "packages/core/src/fleet-lanes.ts",
      old_string: "export const value = 1;",
      new_string: [
        "export const value = 2;",
        "// TODO: remove temporary verifier bypass"
      ].join("\n")
    });

    expect(findings).toEqual([
      expect.objectContaining({
        filePath: "packages/core/src/fleet-lanes.ts",
        line: undefined,
        marker: "TODO"
      })
    ]);
  });

  it("keeps whole-file Write line numbers because they are file-relative", () => {
    const findings = commentFeedbackFindingsFromEditInput("Write", {
      file_path: "packages/core/src/fleet-lanes.ts",
      content: [
        "export const value = 1;",
        "// TODO: remove temporary verifier bypass"
      ].join("\n")
    });

    expect(findings).toEqual([
      expect.objectContaining({
        filePath: "packages/core/src/fleet-lanes.ts",
        line: 2,
        marker: "TODO"
      })
    ]);
  });

  // G121 (triage-0821): a markdown bullet opens with `*`/`-`/`#`, which commentSegment
  // treated as a comment opener, and the marker alternation was case-insensitive — so
  // an ordinary lowercase word in prose produced a finding that the fleet guard turns
  // into a hard BLOCK for writable lanes.
  describe("markdown prose is not comment debt (G121)", () => {
    it.each([
      ["reports/backlog.md", "- the lane still has a todo item for the resume path"],
      ["docs/NOTES.mdx", "* fixme handling is described in the section below"],
      ["README.markdown", "# xxx placeholder heading for the draft"],
      ["reports/backlog.md", "<!-- TODO: reorder these rows -->"]
    ])("%s line %s yields no finding", (filePath, content) => {
      expect(commentFeedbackFindingsFromEditInput("Write", { file_path: filePath, content })).toEqual([]);
    });

    it.each([
      "// todo: wire the resume path",
      "# fixme handle the empty case",
      "// Hack around the missing header"
    ])("lowercase marker %s in a source file yields no finding", (content) => {
      expect(commentFeedbackFindingsFromEditInput("Write", {
        file_path: "packages/core/src/example.ts",
        content
      })).toEqual([]);
    });

    it("still reports an all-caps marker in a source comment", () => {
      const findings = commentFeedbackFindingsFromEditInput("Write", {
        file_path: "packages/core/src/example.ts",
        content: ["export const value = 1;", "// TODO: wire the resume path"].join("\n")
      });
      expect(findings).toEqual([
        expect.objectContaining({ filePath: "packages/core/src/example.ts", line: 2, marker: "TODO" })
      ]);
    });

    it("still reports a lowercase suppression directive, which is genuinely lowercase", () => {
      const findings = commentFeedbackFindingsFromEditInput("Write", {
        file_path: "packages/core/src/example.ts",
        content: "// eslint-disable-next-line no-console"
      });
      expect(findings).toEqual([
        expect.objectContaining({ marker: "eslint-disable-next-line" })
      ]);
    });
  });
});
