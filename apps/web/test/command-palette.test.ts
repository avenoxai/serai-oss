import { describe, expect, it } from "vitest";
import {
  filterCommands,
  rankDocuments,
  type PaletteCommand,
  type PaletteDocument
} from "../components/ui-bits/command-palette";

// ---------------------------------------------------------------------------
// Helpers — small fixtures built per-test so nothing is shared/mutated.
// We assert INVARIANTS (subset, ordering, ranking, case-insensitivity) rather
// than pinning fixture ids that would rot when new records are added.
// ---------------------------------------------------------------------------

function doc(id: string, title: string, path: string, extra?: Partial<PaletteDocument>): PaletteDocument {
  return { id, title, path, ...extra };
}

function ids(docs: Array<{ id: string }>): string[] {
  return docs.map((d) => d.id);
}

/** Assert the result is a subset of the input array — the gating guard. */
function expectSubset(result: Array<{ id: string }>, input: Array<{ id: string }>) {
  const allowed = new Set(input.map((x) => x.id));
  for (const r of result) {
    expect(allowed.has(r.id)).toBe(true);
  }
  // Every element must be referentially one of the inputs (no fabricated objects
  // for the rank path, which returns the original document objects).
}

describe("rankDocuments", () => {
  describe("empty query", () => {
    it("returns the first N documents in input order", () => {
      const docs = [
        doc("a", "Alpha", "notes/alpha.md"),
        doc("b", "Beta", "notes/beta.md"),
        doc("c", "Gamma", "notes/gamma.md")
      ];
      expect(ids(rankDocuments("", docs, 2))).toEqual(["a", "b"]);
    });

    it("treats a whitespace-only query as empty", () => {
      const docs = [doc("a", "Alpha", "a.md"), doc("b", "Beta", "b.md")];
      expect(ids(rankDocuments("   ", docs))).toEqual(["a", "b"]);
    });

    it("defaults the limit to 50 when omitted", () => {
      const docs = Array.from({ length: 60 }, (_, i) => doc(`d${i}`, `Doc ${i}`, `d${i}.md`));
      expect(rankDocuments("", docs)).toHaveLength(50);
    });

    it("returns the whole array when limit exceeds length", () => {
      const docs = [doc("a", "Alpha", "a.md"), doc("b", "Beta", "b.md")];
      expect(ids(rankDocuments("", docs, 99))).toEqual(["a", "b"]);
    });

    it("returns an empty array for an empty input", () => {
      expect(rankDocuments("", [])).toEqual([]);
      expect(rankDocuments("anything", [])).toEqual([]);
    });

    it("returns nothing for a non-positive limit", () => {
      const docs = [doc("a", "Alpha", "a.md")];
      expect(rankDocuments("", docs, 0)).toEqual([]);
      expect(rankDocuments("", docs, -5)).toEqual([]);
      expect(rankDocuments("alpha", docs, 0)).toEqual([]);
    });

    it("floats leadIds (pinned/recent) to the top in order, then the rest in input order", () => {
      const docs = [doc("a", "Alpha", "a.md"), doc("b", "Beta", "b.md"), doc("c", "Gamma", "c.md")];
      expect(ids(rankDocuments("", docs, 50, ["c", "a"]))).toEqual(["c", "a", "b"]);
    });

    it("ignores leadIds not present in docs (subset guarantee holds)", () => {
      const docs = [doc("a", "Alpha", "a.md"), doc("b", "Beta", "b.md")];
      expect(ids(rankDocuments("", docs, 50, ["zzz", "b"]))).toEqual(["b", "a"]);
    });

    it("does not duplicate a doc that appears in leadIds", () => {
      const docs = [doc("a", "Alpha", "a.md"), doc("b", "Beta", "b.md")];
      const result = ids(rankDocuments("", docs, 50, ["a", "a", "b"]));
      expect(result).toEqual(["a", "b"]);
    });

    it("applies the limit AFTER lead ordering", () => {
      const docs = [doc("a", "Alpha", "a.md"), doc("b", "Beta", "b.md"), doc("c", "Gamma", "c.md")];
      expect(ids(rankDocuments("", docs, 2, ["c"]))).toEqual(["c", "a"]);
    });

    it("ignores leadIds for a non-empty query (match quality wins)", () => {
      const docs = [doc("a", "Alpha", "a.md"), doc("b", "Beta", "b.md")];
      // 'beta' matches only b; leadIds=[a] must NOT float a above the actual match.
      expect(ids(rankDocuments("beta", docs, 50, ["a"]))).toEqual(["b"]);
    });
  });

  describe("matching", () => {
    it("matches by title case-insensitively", () => {
      const docs = [doc("a", "Roadmap", "x.md"), doc("b", "Budget", "y.md")];
      expect(ids(rankDocuments("ROAD", docs))).toEqual(["a"]);
      expect(ids(rankDocuments("road", docs))).toEqual(["a"]);
    });

    it("matches by path case-insensitively when the title does not match", () => {
      const docs = [doc("a", "Untitled", "Specs/API.md"), doc("b", "Other", "misc/notes.md")];
      expect(ids(rankDocuments("specs", docs))).toEqual(["a"]);
      expect(ids(rankDocuments("API", docs))).toEqual(["a"]);
    });

    it("drops documents that match neither title nor path", () => {
      const docs = [doc("a", "Alpha", "a.md"), doc("b", "Beta", "b.md")];
      expect(rankDocuments("zzz-nope", docs)).toEqual([]);
    });

    it("respects the limit on matched results", () => {
      const docs = [
        doc("a", "Report one", "a.md"),
        doc("b", "Report two", "b.md"),
        doc("c", "Report three", "c.md")
      ];
      expect(rankDocuments("report", docs, 2)).toHaveLength(2);
    });
  });

  describe("ranking tiers", () => {
    it("ranks a prefix match above a mid-substring match", () => {
      const docs = [
        doc("mid", "Unplanned", "x.md"), // 'plan' is mid-substring
        doc("pre", "Planner", "y.md") // 'plan' is a prefix
      ];
      expect(ids(rankDocuments("plan", docs))).toEqual(["pre", "mid"]);
    });

    it("ranks a word-boundary match above a mid-substring match", () => {
      const docs = [
        doc("mid", "Snapshotting", "x.md"), // 'shot' mid-substring
        doc("boundary", "Money shot", "y.md") // 'shot' at a word boundary (after space)
      ];
      expect(ids(rankDocuments("shot", docs))).toEqual(["boundary", "mid"]);
    });

    it("treats a path-separator '/' as a word boundary", () => {
      const docs = [
        doc("mid", "x", "archive/oldnotes.md"), // 'notes' mid-substring in 'oldnotes'
        doc("boundary", "y", "team/notes.md") // 'notes' right after '/'
      ];
      expect(ids(rankDocuments("notes", docs))).toEqual(["boundary", "mid"]);
    });

    it("weights a title match above a path-only match", () => {
      const docs = [
        doc("pathonly", "Untitled", "deploy/guide.md"), // 'deploy' only in path
        doc("titled", "Deploy guide", "misc/x.md") // 'deploy' in title
      ];
      expect(ids(rankDocuments("deploy", docs))).toEqual(["titled", "pathonly"]);
    });

    it("is deterministic: equal-scoring docs keep input order (stable sort)", () => {
      const docs = [
        doc("first", "Plan A", "a.md"),
        doc("second", "Plan B", "b.md"),
        doc("third", "Plan C", "c.md")
      ];
      // All three are prefix matches on 'plan' with identical scoring → input order.
      expect(ids(rankDocuments("plan", docs))).toEqual(["first", "second", "third"]);
      // Determinism: repeated calls produce identical output.
      expect(ids(rankDocuments("plan", docs))).toEqual(ids(rankDocuments("plan", docs)));
    });
  });

  describe("subset / gating invariant", () => {
    it("never returns a document outside the passed array (empty query)", () => {
      const docs = [doc("a", "Alpha", "a.md"), doc("b", "Beta", "b.md")];
      const out = rankDocuments("", docs);
      expectSubset(out, docs);
      // Returned objects are the very same references that were passed in.
      for (const r of out) expect(docs.includes(r)).toBe(true);
    });

    it("never returns a document outside the passed array (matched query)", () => {
      const docs = [
        doc("a", "Alpha report", "a.md"),
        doc("b", "Beta report", "b.md"),
        doc("c", "Nope", "c.md")
      ];
      const out = rankDocuments("report", docs);
      expectSubset(out, docs);
      for (const r of out) expect(docs.includes(r)).toBe(true);
    });

    it("returns at most `limit` and always a subset across queries", () => {
      const docs = Array.from({ length: 20 }, (_, i) => doc(`d${i}`, `Note ${i}`, `n${i}.md`));
      for (const q of ["", "note", "n1", "5", "NOTE"]) {
        const out = rankDocuments(q, docs, 5);
        expect(out.length).toBeLessThanOrEqual(5);
        expectSubset(out, docs);
      }
    });
  });
});

describe("filterCommands", () => {
  function cmd(id: string, label: string, keywords?: string): PaletteCommand {
    return { id, label, keywords, run: () => undefined };
  }

  describe("empty query", () => {
    it("returns all commands in input order", () => {
      const commands = [cmd("new", "New document"), cmd("graph", "Open graph")];
      expect(ids(filterCommands("", commands) as Array<{ id: string }>)).toEqual(["new", "graph"]);
    });

    it("treats a whitespace-only query as empty (returns all)", () => {
      const commands = [cmd("a", "Alpha"), cmd("b", "Beta")];
      expect(filterCommands("   ", commands)).toHaveLength(2);
    });

    it("returns a copy, not the same array reference (no caller aliasing)", () => {
      const commands = [cmd("a", "Alpha")];
      const out = filterCommands("", commands);
      expect(out).not.toBe(commands);
      expect(out).toEqual(commands);
    });

    it("returns an empty array for empty input", () => {
      expect(filterCommands("", [])).toEqual([]);
      expect(filterCommands("anything", [])).toEqual([]);
    });
  });

  describe("substring matching", () => {
    it("matches over the label case-insensitively", () => {
      const commands = [cmd("new", "New Document"), cmd("graph", "Open Graph")];
      expect(ids(filterCommands("DOCUMENT", commands) as Array<{ id: string }>)).toEqual(["new"]);
      expect(ids(filterCommands("document", commands) as Array<{ id: string }>)).toEqual(["new"]);
    });

    it("matches over keywords when the label does not contain the query", () => {
      const commands = [
        cmd("new", "New", "create add file"),
        cmd("graph", "Graph", "network nodes")
      ];
      expect(ids(filterCommands("create", commands) as Array<{ id: string }>)).toEqual(["new"]);
      expect(ids(filterCommands("nodes", commands) as Array<{ id: string }>)).toEqual(["graph"]);
    });

    it("matches mid-substring (no anchoring requirement)", () => {
      const commands = [cmd("toggle", "Toggle preview")];
      expect(ids(filterCommands("revie", commands) as Array<{ id: string }>)).toEqual(["toggle"]);
    });

    it("drops commands matching neither label nor keywords", () => {
      const commands = [cmd("new", "New", "create"), cmd("graph", "Graph", "network")];
      expect(filterCommands("zzz-nope", commands)).toEqual([]);
    });

    it("tolerates commands with no keywords field", () => {
      const commands = [cmd("a", "Alpha"), cmd("b", "Beta keyworded", "extra")];
      expect(ids(filterCommands("alpha", commands) as Array<{ id: string }>)).toEqual(["a"]);
      expect(ids(filterCommands("extra", commands) as Array<{ id: string }>)).toEqual(["b"]);
    });
  });

  describe("residual-text handling ('>' is the component's job)", () => {
    it("filters on the residual text after the leading '>' is stripped by the caller", () => {
      const commands = [cmd("new", "New document"), cmd("graph", "Open graph")];
      // The component strips '>' and passes the remainder; here we simulate ">graph".
      const residual = ">graph".slice(1);
      expect(ids(filterCommands(residual, commands) as Array<{ id: string }>)).toEqual(["graph"]);
    });

    it("a residual of just '>' (empty remainder) returns all commands", () => {
      const commands = [cmd("new", "New"), cmd("graph", "Graph")];
      const residual = ">".slice(1);
      expect(filterCommands(residual, commands)).toHaveLength(2);
    });
  });

  describe("subset invariant", () => {
    it("never returns a command outside the passed array", () => {
      const commands = [cmd("a", "Alpha cmd", "x"), cmd("b", "Beta cmd", "y"), cmd("c", "Nope")];
      for (const q of ["", "cmd", "alpha", "x", "CMD"]) {
        const out = filterCommands(q, commands);
        expectSubset(out as Array<{ id: string }>, commands);
        for (const r of out) expect(commands.includes(r)).toBe(true);
      }
    });
  });
});
