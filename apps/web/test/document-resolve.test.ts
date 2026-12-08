import { describe, expect, it } from "vitest";
import { documentBasename, resolveDocumentByPath } from "../lib/document-resolve";

type Doc = { id: string; path: string };

const docs: Doc[] = [
  { id: "d1", path: "notes/beta.md" },
  { id: "d2", path: "notes/alpha.md" },
  { id: "d3", path: "Projects/Serai.md" },
  { id: "d4", path: "archive/beta.md" } // shares the basename "beta" with d1 -> ambiguous
];

describe("documentBasename", () => {
  it.each([
    ["notes/beta.md", "beta"],
    ["beta.md", "beta"],
    ["Projects/Serai.md", "Serai"],
    ["plain", "plain"]
  ])("reduces %s to %s", (path, expected) => {
    expect(documentBasename(path)).toBe(expected);
  });
});

describe("resolveDocumentByPath", () => {
  it("matches an exact stored path", () => {
    expect(resolveDocumentByPath(docs, "notes/alpha.md")?.id).toBe("d2");
  });

  it("matches a normalized full path (case / .md / leading slash insensitive)", () => {
    expect(resolveDocumentByPath(docs, "/Notes/Alpha")?.id).toBe("d2");
    expect(resolveDocumentByPath(docs, "projects/serai.md")?.id).toBe("d3");
  });

  it("resolves an unambiguous basename ([[alpha]] -> notes/alpha.md)", () => {
    expect(resolveDocumentByPath(docs, "alpha")?.id).toBe("d2");
    expect(resolveDocumentByPath(docs, "Serai")?.id).toBe("d3");
  });

  it("refuses an ambiguous basename (two notes named beta) — stays unresolved", () => {
    // Exact/normalized full-path still wins for the precise path...
    expect(resolveDocumentByPath(docs, "notes/beta.md")?.id).toBe("d1");
    // ...but a bare ambiguous basename resolves to nothing rather than an arbitrary pick.
    expect(resolveDocumentByPath(docs, "beta")).toBeUndefined();
  });

  it("returns undefined for an unknown target and for an empty/whitespace path", () => {
    expect(resolveDocumentByPath(docs, "ghost")).toBeUndefined();
    expect(resolveDocumentByPath(docs, "   ")).toBeUndefined();
  });

  it("ignores a defensive #fragment on the incoming path", () => {
    expect(resolveDocumentByPath(docs, "notes/alpha.md#section")?.id).toBe("d2");
  });
});
