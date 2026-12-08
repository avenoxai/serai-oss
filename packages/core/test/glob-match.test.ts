import { describe, expect, it } from "vitest";
import { matchesAnyGlob, matchesGlob } from "../src/glob-match.js";
import { DEFAULT_CONTEXT_SOURCE_EXCLUDE_GLOBS, mergeContextSourceExcludeGlobs } from "../src/context-sources.js";

describe("matchesGlob", () => {
  it.each([
    ["**/*.md", "note.md", true],
    ["**/*.md", "notes/nested/note.md", true],
    ["**/*.md", ".hidden.md", true],
    ["**/*.md", "notes/.hidden.md", true],
    ["**/*.md", "notes/note.txt", false],
    ["*.md", "note.md", true],
    ["*.md", "notes/note.md", false],
    ["note.md", "notes/note.md", false],
    ["notes/*.md", "notes/note.md", true],
    ["notes/*.md", "notes/nested/note.md", false],
    ["notes/**/*.md", "notes/note.md", true],
    ["notes/**/*.md", "notes/nested/note.md", true],
    ["notes/**", "notes", true],
    ["notes/**", "notes/nested/note.md", true],
    ["notes/**", "notes-other/note.md", false],
    ["**/secret-notes/**", "secret-notes/note.md", true],
    ["**/secret-notes/**", "nested/secret-notes/note.md", true],
    ["**/secret-notes/**", "secret-notes-other/note.md", false],
    ["**/.env*", ".env", true],
    ["**/.env*", "notes/.env.local", true],
    ["**/.env*", "notes\narchive/.env.notes.md", true],
    ["**/secret-notes/**", "notes\narchive/secret-notes/note.md", true],
    ["**/.mcp.json", ".mcp.json", true],
    ["**/.mcp.json", "nested/.mcp.json", true],
    ["**/node_modules/**", "node_modules/pkg/note.md", true],
    ["**/node_modules/**", "nested/node_modules/pkg/note.md", true],
    ["notes/note?.md", "notes/note1.md", true],
    ["notes/note?.md", "notes/note12.md", false],
    ["notes/[draft]+(v1).md", "notes/[draft]+(v1).md", true],
    ["notes/[draft]+(v1).md", "notes/draftv1.md", false],
    ["**", "notes/nested/note.md", true],
    ["*", "notes/note.md", false],
    ["", "note.md", false],
    ["**", "", false]
  ])("matches %s against %s as %s", (pattern, relPath, expected) => {
    expect(matchesGlob(pattern, relPath)).toBe(expected);
  });
});

describe("matchesAnyGlob", () => {
  it.each([
    [[], "note.md", false],
    [["notes/*.md", "root.md"], "root.md", true],
    [["notes/*.md", "root.md"], "other/root.md", false],
    [["**/.env*", "**/secret-notes/**"], "nested/secret-notes/note.md", true],
    [["**"], "", false]
  ] as const)("matches one of %j against %s as %s", (globs, relPath, expected) => {
    expect(matchesAnyGlob(globs, relPath)).toBe(expected);
  });
});

describe("mergeContextSourceExcludeGlobs", () => {
  it.each([
    { caller: undefined, expected: ["**/.mcp.json", "**/.env*", "**/node_modules/**"] },
    { caller: [], expected: ["**/.mcp.json", "**/.env*", "**/node_modules/**"] },
    { caller: ["**/drafts/**", "**/.env*", "**/drafts/**"], expected: ["**/.mcp.json", "**/.env*", "**/node_modules/**", "**/drafts/**"] }
  ])("keeps secret defaults and stable unique caller entries: $caller", ({ caller, expected }) => {
    const before = caller?.slice();
    const defaults = DEFAULT_CONTEXT_SOURCE_EXCLUDE_GLOBS.slice();
    const merged = mergeContextSourceExcludeGlobs(caller);
    expect(merged).toEqual(expected);
    expect(caller).toEqual(before);
    merged.push("extra/**");
    expect(DEFAULT_CONTEXT_SOURCE_EXCLUDE_GLOBS).toEqual(defaults);
    expect(caller).toEqual(before);
  });
});
