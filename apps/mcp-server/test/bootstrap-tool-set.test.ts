import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { HUB_HARNESS_BOOTSTRAP_TOOL_NAMES, isSeraiHubBootstrapTool } from "@serai/core";
import { BOOTSTRAP_DOMAINS } from "../src/domain-modules.js";
import { BOOTSTRAP_TOOLS, HUB_TOOL_DOMAIN_MAP, domainForTool } from "../src/tool-domains.js";
import { HubToolLoader, governedCatalogToolForDirectMcpTool, type DeferredToolEntry } from "../src/tool-loader.js";

// gptpro-0916 W-41-12 (+ issue-36 ledger W-36-18).
//
// The eager MCP surface is the first thing every agent client sees, and it was documented by
// hand-typed numbers in three places: the set itself (12), and two prose comments that still
// said 11. A count restated in prose is a claim nobody executes, so it rots silently and the
// next reader plans against the wrong surface. This suite makes the eager set self-checking:
//   1. the declared set must equal an independently-restated fixture (silent add/remove fails);
//   2. `BOOTSTRAP_TOOLS.size` is pinned at 12 (the issue-36 assertion);
//   3. the bootstrap tool -> domain -> BOOTSTRAP_DOMAINS mapping must close in BOTH directions;
//   4. no comment under src/ may state a BOOTSTRAP_TOOLS cardinality that differs from the set.

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = join(packageRoot, "src");

// The declared eager surface, restated here on purpose rather than derived from the source.
// A fixture that is derived from the thing it guards guards nothing.
const DECLARED_BOOTSTRAP_TOOLS = [
  "hub_call",
  "hub_create_hub_token",
  "hub_find_tools",
  "hub_get_context_frame",
  "hub_get_tool_schema",
  "hub_hook_event",
  "hub_identify_agent",
  "hub_invoke_tool",
  "hub_load_tools",
  "hub_request_approval",
  "hub_session_start",
  "hub_skill"
] as const;

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) found.push(full);
  }
  return found.sort();
}

type CommentBlock = { startLine: number; text: string; spans: { start: number; line: number }[] };
type CountClaim = { value: number; index: number };

/** Group consecutive comment lines into one block so a sentence that wraps across lines is
 *  still scanned as one sentence. Only lines that BEGIN a comment count, so a string literal
 *  containing "//" in the middle of a statement is never treated as prose. `spans` records where
 *  each source line starts inside the joined text, so a finding can point at the line that
 *  actually makes the claim rather than at the top of the block (REV-L9 §5). */
export function commentBlocks(source: string): CommentBlock[] {
  const blocks: CommentBlock[] = [];
  let current: { text: string; line: number }[] = [];
  const flush = () => {
    if (!current.length) return;
    let offset = 0;
    const spans = current.map((part) => {
      const span = { start: offset, line: part.line };
      offset += part.text.length + 1; // +1 for the space the join inserts
      return span;
    });
    blocks.push({ startLine: current[0]!.line, text: current.map((part) => part.text).join(" "), spans });
    current = [];
  };
  source.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    if (!/^(?:\/\/|\/\*|\*)/.test(trimmed)) {
      flush();
      return;
    }
    current.push({ text: trimmed.replace(/^(?:\/\/+|\/\*+|\*+\/?)/, "").trim(), line: index + 1 });
  });
  flush();
  return blocks;
}

/** The source line a match at `index` falls on. */
export function lineForOffset(block: CommentBlock, index: number): number {
  let line = block.startLine;
  for (const span of block.spans) {
    if (span.start > index) break;
    line = span.line;
  }
  return line;
}

// A membership index is a cardinality claim wearing a different hat: "hub_skill is the twelfth"
// asserts the set size just as "there are 12" does, and it rots the same way.
const ORDINAL_WORDS: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9,
  tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15,
  sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20
};

// Only scanned inside a block that is about the eager surface, so an ordinal elsewhere is never
// read as a count.
const EAGER_SURFACE_BLOCK = /BOOTSTRAP_TOOLS|\beager(?:ly)?\b/i;

/** Numbers a comment claims as the size of the eager tool surface.
 *
 *  Anchored on a tool-count noun in every case, never on bare digits: the same blocks contain
 *  "Phase 2", "P2.R1", "AX-9" and "(Groups 4/5)", and a bare-digit scan would read all of those
 *  as counts. Covers the three prose forms that actually occur in this package — the identifier
 *  form, the "N tools registered EAGERLY" / "N eager tools" form (which never writes
 *  BOOTSTRAP_TOOLS at all, and is how http.ts kept a stale 9 invisible), and the word ordinal. */
export function eagerToolCountClaims(text: string): CountClaim[] {
  const claims: CountClaim[] = [];
  for (const pattern of [
    // "the 11 BOOTSTRAP_TOOLS", "12 eager BOOTSTRAP_TOOLS"
    /\b(\d+)\s+(?:[A-Za-z-]+\s+){0,2}?BOOTSTRAP_TOOLS\b/g,
    // "BOOTSTRAP_TOOLS is exactly 12", "BOOTSTRAP_TOOLS currently has 11 members"
    /\bBOOTSTRAP_TOOLS\b[^.]{0,80}?\b(?:is|are|has|have|contains|holds|numbers)\s+(?:exactly\s+|currently\s+)*(\d+)\b/g,
    // "The 12 tools registered EAGERLY before transport connect"
    /\b(\d+)\s+(?:[A-Za-z-]+\s+){0,2}?tools?\s+(?:are\s+|is\s+)?registered\s+eagerly\b/gi,
    // "9 eager tools", "4 eagerly-registered bootstrap tools"
    /\b(\d+)\s+eager(?:ly[- ]registered)?\s+(?:bootstrap\s+)?tools?\b/gi,
    // "12 bootstrap tools"
    /\b(\d+)\s+bootstrap\s+tools?\b/gi
  ]) {
    for (const match of text.matchAll(pattern)) {
      claims.push({ value: Number(match[1]), index: match.index ?? 0 });
    }
  }
  if (EAGER_SURFACE_BLOCK.test(text)) {
    // "`hub_skill` is the twelfth". Restricted to the "is the <ordinal>" form so that
    // "their bootstrap tools are in the first ListTools manifest" is not read as a claim.
    for (const match of text.matchAll(/\b(?:is|was|becomes|became)\s+the\s+([a-z]+)\b/gi)) {
      const value = ORDINAL_WORDS[(match[1] ?? "").toLowerCase()];
      if (value !== undefined) claims.push({ value, index: match.index ?? 0 });
    }
  }
  return claims;
}

describe("BOOTSTRAP_TOOLS declared eager surface", () => {
  it("keeps harness discovery allowances inside the eager MCP surface", () => {
    expect(HUB_HARNESS_BOOTSTRAP_TOOL_NAMES).toEqual(expect.arrayContaining(["hub_find_tools", "hub_get_tool_schema"]));
    for (const name of HUB_HARNESS_BOOTSTRAP_TOOL_NAMES) {
      expect(BOOTSTRAP_TOOLS.has(name)).toBe(true);
      expect(isSeraiHubBootstrapTool(`mcp__serai__${name}`)).toBe(true);
    }
    expect(isSeraiHubBootstrapTool("mcp__serai__hub_call")).toBe(false);
    expect(isSeraiHubBootstrapTool("mcp__serai__hub_create_hub_token")).toBe(false);
  });
  it("declares exactly the documented tool set", () => {
    expect([...BOOTSTRAP_TOOLS].sort()).toEqual([...DECLARED_BOOTSTRAP_TOOLS]);
  });

  it("holds exactly 12 tools", () => {
    // W-36-18: the number the two stale comments disagreed with.
    expect(BOOTSTRAP_TOOLS.size).toBe(12);
    expect(BOOTSTRAP_TOOLS.size).toBe(DECLARED_BOOTSTRAP_TOOLS.length);
  });

  it("has no duplicate members after the Set collapses them", () => {
    // A duplicated literal in the source array would silently shrink the set; the fixture
    // above is the only thing that can catch it, so state the relationship explicitly.
    expect(new Set(DECLARED_BOOTSTRAP_TOOLS).size).toBe(DECLARED_BOOTSTRAP_TOOLS.length);
  });
});

describe("BOOTSTRAP_TOOLS <-> BOOTSTRAP_DOMAINS closure", () => {
  it.each([...DECLARED_BOOTSTRAP_TOOLS])("%s resolves to a domain inside BOOTSTRAP_DOMAINS", (tool) => {
    const domain = HUB_TOOL_DOMAIN_MAP[tool];
    expect(domain, `${tool} is not keyed in HUB_TOOL_DOMAIN_MAP`).toBeDefined();
    expect(domainForTool(tool)).toBe(domain);
    expect(BOOTSTRAP_DOMAINS).toContain(domain);
  });

  it.each([...BOOTSTRAP_DOMAINS])("%s carries at least one bootstrap tool", (domain) => {
    const carried = [...BOOTSTRAP_TOOLS].filter((tool) => HUB_TOOL_DOMAIN_MAP[tool] === domain);
    expect(carried.length, `${domain} is imported at startup but carries no bootstrap tool`).toBeGreaterThan(0);
  });

  it("imports no startup domain module that is not needed for a bootstrap tool", () => {
    const needed = new Set([...BOOTSTRAP_TOOLS].map((tool) => HUB_TOOL_DOMAIN_MAP[tool]));
    expect([...BOOTSTRAP_DOMAINS].sort()).toEqual([...needed].sort());
  });
});

describe("eagerToolCountClaims", () => {
  const values = (text: string) => eagerToolCountClaims(text).map((claim) => claim.value);

  it.each([
    ["the 11 BOOTSTRAP_TOOLS register eagerly", [11]],
    ["Domains whose modules carry one of the 11 BOOTSTRAP_TOOLS.", [11]],
    ["there are 4 eager BOOTSTRAP_TOOLS", [4]],
    ["BOOTSTRAP_TOOLS is exactly 12", [12]],
    ["BOOTSTRAP_TOOLS currently has 11 members", [11]],
    // REV-L9 §4 — the three forms that used to slip past the identifier-anchored scan.
    ["The 12 tools registered EAGERLY before transport connect (Phase 2 P2.R1/P2.R2).", [12]],
    ["the lazy-load tool deferral (9 eager tools, the rest behind hub_load_tools)", [9]],
    ["`hub_skill` is the twelfth and the ONLY skills-domain eager tool", [12]],
    ["a target of 4 bootstrap tools", [4]],
    ["6 eagerly-registered bootstrap tools", [6]]
  ] as const)("reads %j as %j", (text, expected) => {
    expect(values(text)).toEqual([...expected]);
  });

  it.each([
    ["The BOOTSTRAP_TOOLS register eagerly (before the transport connects)."],
    ["Phase 2 (Context Economics) P2.R1 — BOOTSTRAP_TOOLS route through this loader."],
    ["listed here ahead of their own registration (Groups 4/5)"],
    ["`BOOTSTRAP_TOOLS.size` (tool-domains.ts) is the only count"],
    // The ordinal scan must not fire on an ordinal that indexes something else.
    ["so their bootstrap tools are in the first ListTools manifest"],
    ["AX-9's injected full-catalog option publishes eagerly"],
    ["this is the single registration gate for every eager module"],
    // Ordinals outside an eager-surface block are not counts at all.
    ["the receipt is the second row written"],
    [""]
  ])("reads %j as no claim", (text) => {
    expect(values(text)).toEqual([]);
  });

  it("groups a claim that wraps across two comment lines and points at the claiming line", () => {
    const blocks = commentBlocks("// preamble\n// there are 11\n// BOOTSTRAP_TOOLS\nconst x = 1;\n");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.startLine).toBe(1);
    const claims = eagerToolCountClaims(blocks[0]!.text);
    expect(claims.map((claim) => claim.value)).toEqual([11]);
    // REV-L9 §5: the pointer is the line carrying the number, not the block head.
    expect(lineForOffset(blocks[0]!, claims[0]!.index)).toBe(2);
  });

  it("points at the claiming line for a single-line block too", () => {
    const blocks = commentBlocks("const y = 2;\n// intro sentence\n// the 9 eager tools\n");
    expect(blocks).toHaveLength(1);
    const claims = eagerToolCountClaims(blocks[0]!.text);
    expect(lineForOffset(blocks[0]!, claims[0]!.index)).toBe(3);
  });

  it("does not treat a mid-statement string literal as prose", () => {
    const blocks = commentBlocks('const note = "the 11 BOOTSTRAP_TOOLS";\n');
    expect(blocks).toEqual([]);
  });
});

describe("mcp-server source comments", () => {
  it("states no eager-surface cardinality that differs from BOOTSTRAP_TOOLS.size", () => {
    const drift: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      for (const block of commentBlocks(readFileSync(file, "utf8"))) {
        for (const claim of eagerToolCountClaims(block.text)) {
          if (claim.value !== BOOTSTRAP_TOOLS.size) {
            drift.push(`${relative(packageRoot, file)}:${lineForOffset(block, claim.index)} claims ${claim.value}`);
          }
        }
      }
    }
    expect(drift, `stale eager-tool counts: ${drift.join(", ")}`).toEqual([]);
  });

  it("scans a non-empty set of source files", () => {
    // Guard against the scan silently passing because the walk found nothing.
    const files = sourceFiles(srcRoot);
    expect(files.length).toBeGreaterThan(20);
    expect(files.some((file) => file.endsWith("tool-loader.ts"))).toBe(true);
    expect(files.some((file) => file.endsWith("domain-modules.ts"))).toBe(true);
  });
});


describe("tool domain lookup and atomic dynamic replacement", () => {
  function dynamicEntry(): DeferredToolEntry {
    return {
      description: "Fixture generated tool",
      inputSchema: {},
      rawInputSchema: { type: "object", properties: {} },
      handler: async () => ({ content: [] }),
      options: { domain: "proxies", dynamic: true }
    };
  }

  it.each(["toString", "constructor", "__proto__"])("treats prototype name %s as an ordinary unmapped tool", (name) => {
    expect(domainForTool(name)).toBe("hub");
    expect(governedCatalogToolForDirectMcpTool(name)).toBeUndefined();
    const loader = new HubToolLoader(() => {});
    const entry = { ...dynamicEntry(), rawInputSchema: undefined, options: {} };
    loader.add(name, entry);
    expect(loader.getEntry(name)).toBe(entry);
    expect(loader.domainNames("proxies")).toEqual([]);
  });

  it.each([
    ["omitted batch", undefined],
    ["null batch", null],
    ["null tuple", [null]],
    ["missing entry", [["proxy_new"]]],
    ["null entry", [["proxy_new", null]]],
    ["empty name", [["", dynamicEntry()]]],
    ["duplicate name", [["proxy_new", dynamicEntry()], ["proxy_new", dynamicEntry()]]],
    ["invalid handler", [["proxy_new", { ...dynamicEntry(), handler: null }]]],
    ["missing schema", [["proxy_new", { ...dynamicEntry(), inputSchema: null }]]],
    ["array raw schema", [["proxy_new", { ...dynamicEntry(), rawInputSchema: [] }]]],
    ["null cached validator", [["proxy_new", { ...dynamicEntry(), runtimeInputSchema: null }]]],
    ["cached validator without parser", [["proxy_new", { ...dynamicEntry(), runtimeInputSchema: {} }]]],
    ["cached validator with invalid parser", [["proxy_new", { ...dynamicEntry(), runtimeInputSchema: { parseAsync: 1 } }]]],
    ["wrong domain", [["proxy_new", { ...dynamicEntry(), options: { domain: "memory", dynamic: true } }]]],
    ["static entry", [["proxy_new", { ...dynamicEntry(), options: { domain: "proxies" } }]]],
    ["late invalid entry", [["proxy_new", dynamicEntry()], ["proxy_bad", { ...dynamicEntry(), options: null }]]]
  ])("rejects %s before unregistering or publishing any tool", (_label, input) => {
    const published: string[] = [];
    const removed: string[] = [];
    const loader = new HubToolLoader((name) => published.push(name), (name) => removed.push(name));
    const old = dynamicEntry();
    loader.add("proxy_old", old);
    published.length = 0;
    expect(() => loader.replaceDynamicDomain("proxies", input as Array<[string, DeferredToolEntry]>)).toThrow();
    expect(loader.getEntry("proxy_old")).toBe(old);
    expect(loader.domainNames("proxies")).toEqual(["proxy_old"]);
    expect(loader.isLoaded("proxy_old")).toBe(true);
    expect(loader.getEntry("proxy_new")).toBeUndefined();
    expect(published).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("preflights governed-handler rejection before removing existing tools", () => {
    const removed: string[] = [];
    const loader = new HubToolLoader(() => {}, (name) => removed.push(name));
    const old = dynamicEntry();
    loader.add("proxy_old", old);
    expect(() => loader.replaceDynamicDomain("proxies", [["hub_record_memory", dynamicEntry()]])).toThrow(/invokeGovernedMcpTool/);
    expect(loader.getEntry("proxy_old")).toBe(old);
    expect(removed).toEqual([]);
  });

  it("preserves another domain's entries when a replacement collides with their name", () => {
    const loader = new HubToolLoader(() => {});
    const staticEntry = { ...dynamicEntry(), options: { domain: "memory" as const } };
    loader.add("fixture_existing", staticEntry);
    const old = dynamicEntry();
    loader.add("proxy_old", old);
    expect(() => loader.replaceDynamicDomain("proxies", [["fixture_existing", dynamicEntry()]])).toThrow();
    expect(loader.getEntry("fixture_existing")).toBe(staticEntry);
    expect(loader.getEntry("proxy_old")).toBe(old);
  });

  it("accepts a real cached Zod validator and preserves its validation behavior", async () => {
    const loader = new HubToolLoader(() => {});
    loader.add("proxy_old", dynamicEntry());
    const runtimeInputSchema = z.object({ title: z.string() });
    const next = { ...dynamicEntry(), runtimeInputSchema };

    expect(loader.replaceDynamicDomain("proxies", [["proxy_new", next]])).toEqual(["proxy_old", "proxy_new"]);
    expect(loader.getEntry("proxy_new")?.runtimeInputSchema).toBe(runtimeInputSchema);
    await expect(loader.getEntry("proxy_new")!.runtimeInputSchema!.parseAsync({ title: "Valid" }))
      .resolves.toEqual({ title: "Valid" });
    await expect(loader.getEntry("proxy_new")!.runtimeInputSchema!.parseAsync({ title: 1 })).rejects.toThrow();
  });

  it("allows valid replacement and intentional empty clearing without touching other domains", () => {
    const published: string[] = [];
    const removed: string[] = [];
    const loader = new HubToolLoader((name) => published.push(name), (name) => removed.push(name));
    const other = { ...dynamicEntry(), options: { domain: "memory" as const } };
    loader.add("fixture_other", other);
    loader.add("proxy_old", dynamicEntry());
    published.length = 0;
    const next = dynamicEntry();
    expect(loader.replaceDynamicDomain("proxies", [["proxy_new", next]])).toEqual(["proxy_old", "proxy_new"]);
    expect(loader.getEntry("proxy_new")).toBe(next);
    expect(removed).toEqual(["proxy_old"]);
    expect(published).toEqual(["proxy_new"]);
    expect(loader.replaceDynamicDomain("proxies", [])).toEqual(["proxy_new"]);
    expect(loader.getEntry("proxy_new")).toBeUndefined();
    expect(loader.getEntry("fixture_other")).toBe(other);
  });
});
