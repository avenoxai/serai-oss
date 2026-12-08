import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireExportedPath } from "./helpers/public-export-absent.js";

/**
 * ADR reconciliation inventory gate (gptpro-0916 W-41-8, issue-41 ledger #9/#26).
 *
 * The repository carries architecture decisions in three homes at once: 24 tracked
 * `docs/architecture/adr-*.md`, 20 `adrs/000N-*.md` that `.gitignore` keeps out of every
 * clone, and 2 that landed loose in `docs/`. A fresh clone can resolve zero citations of
 * ADR 0001-0020. `docs/decisions/INDEX.md` is the inventory of that split — a list, not a
 * move: W-41-8 renumbers nothing, moves nothing and deletes nothing, and whether `adrs/`
 * becomes tracked is decision D-6, still open.
 *
 * Everything below is DERIVED from the tree at test time. The `adrs/` home is gitignored,
 * so a clone that lacks it must still pass: the gate asserts that every ADR that IS on
 * disk is indexed, never that a particular file exists.
 */

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const indexRelativePath = "docs/decisions/INDEX.md";

/** The three homes an architecture decision can live in, with the filename shape each uses. */
export const ADR_HOMES: ReadonlyArray<{ readonly home: string; readonly filename: RegExp }> = [
  { home: "docs/architecture", filename: /^adr-.+\.md$/ },
  { home: "docs", filename: /^adr-.+\.md$/ },
  { home: "adrs", filename: /^\d{4}-.+\.md$/ }
];

/**
 * Repo-relative paths of every ADR present on disk, sorted.
 *
 * A missing home is not an error: `adrs/` is gitignored (`.gitignore:75`), so it is absent
 * from every clone and from every git worktree cut from this repository.
 */
export function adrFilesOnDisk(root: string): string[] {
  const found: string[] = [];
  for (const { home, filename } of ADR_HOMES) {
    const directory = join(root, home);
    if (!existsSync(directory)) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !filename.test(entry.name)) continue;
      found.push(`${home}/${entry.name}`);
    }
  }
  return found.sort();
}

/** Repo-relative ADR paths the index names, sorted. */
export function adrPathsNamedIn(index: string): string[] {
  const paths = new Set<string>();
  for (const match of index.matchAll(/`((?:docs\/architecture\/adr-|docs\/adr-|adrs\/)[^`]+\.md)`/g)) {
    paths.add(match[1] as string);
  }
  return [...paths].sort();
}

/** Per-home file counts the index states in its summary table. */
export function statedHomeCounts(index: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const match of index.matchAll(/^\|\s*`([^`]+)`\s*\|\s*(\d+)\s*\|/gm)) {
    counts[match[1] as string] = Number(match[2]);
  }
  return counts;
}

/** Per-home file counts the index states in each home's section heading (`## \`home/\` — N …`). */
export function statedSectionCounts(index: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const match of index.matchAll(/^## `([^`]+?)\/?`\s+—\s+(\d+)\b/gm)) {
    counts[match[1] as string] = Number(match[2]);
  }
  return counts;
}

const files = adrFilesOnDisk(repoRoot);
const indexPath = join(repoRoot, indexRelativePath);
const index = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : undefined;

const fixtures: string[] = [];
function fixtureTree(layout: Record<string, readonly string[]>): string {
  const root = mkdtempSync(join(tmpdir(), "serai-adr-index-"));
  fixtures.push(root);
  for (const [directory, names] of Object.entries(layout)) {
    mkdirSync(join(root, directory), { recursive: true });
    for (const name of names) writeFileSync(join(root, directory, name), "# fixture\n");
  }
  return root;
}

afterEach(() => {
  while (fixtures.length > 0) rmSync(fixtures.pop() as string, { recursive: true, force: true });
});

describe("adrFilesOnDisk", () => {
  it("collects every home that exists, sorted", () => {
    const root = fixtureTree({
      "docs/architecture": ["adr-alpha-v1.md", "notes.md"],
      docs: ["adr-0021-thing.md", "ARCHITECTURE.md"],
      adrs: ["0001-first.md", "README.md"]
    });
    expect(adrFilesOnDisk(root)).toEqual([
      "adrs/0001-first.md",
      "docs/adr-0021-thing.md",
      "docs/architecture/adr-alpha-v1.md"
    ]);
  });

  it("does not fail on a clone that lacks the gitignored adrs/ home", () => {
    const root = fixtureTree({ "docs/architecture": ["adr-alpha-v1.md"], docs: [] });
    expect(existsSync(join(root, "adrs"))).toBe(false);
    expect(adrFilesOnDisk(root)).toEqual(["docs/architecture/adr-alpha-v1.md"]);
  });

  it("returns nothing for a tree with no ADR homes at all", () => {
    expect(adrFilesOnDisk(fixtureTree({ src: ["index.ts"] }))).toEqual([]);
  });

  it("ignores files that do not match each home's filename shape", () => {
    const root = fixtureTree({
      "docs/architecture": ["context-engineering-v2.md", "adr.md"],
      adrs: ["draft-notes.md", "21-short.md"]
    });
    expect(adrFilesOnDisk(root)).toEqual([]);
  });
});

describe("adrPathsNamedIn", () => {
  it("reads backticked ADR paths from all three homes", () => {
    const markdown = "| `adrs/0005-skill-forge.md` | `docs/architecture/adr-x-v1.md` | `docs/adr-0021-y.md` |";
    expect(adrPathsNamedIn(markdown)).toEqual([
      "adrs/0005-skill-forge.md",
      "docs/adr-0021-y.md",
      "docs/architecture/adr-x-v1.md"
    ]);
  });

  it.each([
    ["an empty document", ""],
    ["prose with no backticked paths", "docs/architecture/adr-x-v1.md mentioned bare"],
    ["an unrelated path", "`packages/core/src/index.ts`"]
  ])("returns nothing for %s", (_label, markdown) => {
    expect(adrPathsNamedIn(markdown)).toEqual([]);
  });

  it("de-duplicates a path mentioned more than once", () => {
    expect(adrPathsNamedIn("`adrs/0001-a.md` and again `adrs/0001-a.md`")).toEqual(["adrs/0001-a.md"]);
  });
});

describe("statedHomeCounts", () => {
  it("reads the summary table's per-home counts", () => {
    const markdown = ["| Home | Files | Tracked |", "|---|---:|---|", "| `docs/architecture` | 24 | yes |", "| `adrs` | 20 | no |"].join("\n");
    expect(statedHomeCounts(markdown)).toEqual({ "docs/architecture": 24, adrs: 20 });
  });

  it("returns nothing when there is no summary table", () => {
    expect(statedHomeCounts("# Decisions\n\nprose only\n")).toEqual({});
  });
});

describe("statedSectionCounts", () => {
  it("reads each home's count from its section heading, with or without a trailing slash", () => {
    const text = "## `docs/architecture/` — 26 tracked, slug ids\n\n## `adrs/` — 20 untracked\n\n## `docs` — 2 tracked\n";
    expect(statedSectionCounts(text)).toEqual({ "docs/architecture": 26, adrs: 20, docs: 2 });
  });

  it("ignores headings that state no count", () => {
    expect(statedSectionCounts("## Homes\n\n## `docs/architecture/` — slug ids\n")).toEqual({});
  });
});

describe("docs/decisions/INDEX.md (W-41-8)", () => {
  // The decision index and the ADR homes it inventories are private docs; the pure helpers
  // above keep running in every tree.
  beforeEach((context) => requireExportedPath(context, indexRelativePath));

  it("exists", () => {
    // Red before W-41-8: the repository had no decision index at all.
    expect(index, `${indexRelativePath} is missing`).toBeTypeOf("string");
  });

  it("finds ADRs on disk to index", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it("names every ADR present in the tree", () => {
    const named = new Set(adrPathsNamedIn(index ?? ""));
    // Derived, not a literal count: a new ADR in ANY home fails here until it is indexed.
    expect(files.filter((file) => !named.has(file))).toEqual([]);
  });

  it("does not invent rows for the tracked homes", () => {
    const onDisk = new Set(files);
    const phantom = adrPathsNamedIn(index ?? "")
      .filter((path) => !path.startsWith("adrs/"))
      .filter((path) => !onDisk.has(path));
    // `adrs/` is exempt: it is gitignored, so its rows are inventory of a home this
    // checkout cannot see. Every tracked-home row must resolve.
    expect(phantom).toEqual([]);
  });

  it("states a per-home count that matches every home present on disk", () => {
    const stated = statedHomeCounts(index ?? "");
    for (const { home } of ADR_HOMES) {
      expect(Object.keys(stated)).toContain(home);
      if (!existsSync(join(repoRoot, home))) continue;
      // Exact home, not a prefix: `docs/architecture/adr-x.md` belongs to
      // `docs/architecture`, never to `docs`.
      const actual = files.filter((file) => file.slice(0, file.lastIndexOf("/")) === home).length;
      expect({ home, stated: stated[home] }).toEqual({ home, stated: actual });
    }
  });

  it("states the same count in each home's section heading as in the summary table", () => {
    // The summary table is checked against the disk above; a section heading that drifts from it
    // (25 vs 26 when skill-usage-priority.v0 landed) would otherwise go unnoticed.
    const table = statedHomeCounts(index ?? "");
    const sections = statedSectionCounts(index ?? "");
    for (const { home } of ADR_HOMES) {
      expect({ home, section: sections[home] }).toEqual({ home, section: table[home] });
    }
  });

  it("records tracked-vs-gitignored for the untracked home", () => {
    expect(index).toMatch(/\.gitignore/);
    expect(index).toMatch(/untracked|gitignored/i);
  });

  it("preserves every original id — no renumbering by filesystem order", () => {
    const mismatched: string[] = [];
    for (const path of adrPathsNamedIn(index ?? "").filter((candidate) => candidate.startsWith("adrs/"))) {
      const id = /^adrs\/(\d{4})-/.exec(path)?.[1];
      // Any line may MENTION the path (the overlaps notes do); at least one must BIND it
      // to the id its filename carries.
      const bound = (index ?? "")
        .split("\n")
        .some((line) => line.includes(`\`${path}\``) && line.includes(`ADR-${id}`));
      if (!id || !bound) mismatched.push(path);
    }
    expect(mismatched).toEqual([]);
  });

  it("says out loud that nothing was renumbered, moved or deleted", () => {
    expect(index).toMatch(/no renumbering/i);
    expect(index).toMatch(/no (file )?move/i);
    expect(index).toMatch(/no deletion/i);
  });

  it("leaves decision D-6 open rather than resolving it", () => {
    expect(index).toMatch(/D-6/);
    expect(index).toMatch(/open|undecided|not decided/i);
  });

  it.each([
    ["skill forge", "adrs/0005-skill-forge.md", ["adr-skill-forge-model-authority-v1", "adr-skills-continuous-learning-v1"]],
    ["memory provider", "adrs/0011-mem0-mvp-memory-provider.md", ["adr-memory-provider-neutrality-v1"]],
    ["war room", "adrs/0019-war-room.md", ["war-room-retention-contract"]]
  ])("flags the %s topic overlap", (_label, older, newer) => {
    const overlaps = (index ?? "").slice((index ?? "").search(/##\s+.*overlap/i));
    expect(overlaps).toContain(older);
    for (const counterpart of newer) expect(overlaps).toContain(counterpart);
  });
});
