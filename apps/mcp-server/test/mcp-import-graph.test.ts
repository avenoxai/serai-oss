import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { HUB_TOOL_DOMAINS } from "../src/tool-domains.js";
import { PROXY_TOOL_DOMAIN } from "../src/proxy-tools.js";
import { BOOTSTRAP_DOMAINS } from "../src/domain-modules.js";

/**
 * W-36-21. The MCP stdio entry's startup cost is whatever its EAGER static import graph reaches.
 * `domain-modules.ts` (Context Economics finding #12) moved all 29 tool domains behind
 * `await import("./tools/<domain>.js")` so a cold server parses only the bootstrap-bearing
 * modules — but that guarantee lived in a comment. One ordinary-looking `import { … } from
 * "./tools/memory.js"` re-attaches a domain to every server start, and nothing in the suite would
 * have noticed: the lazy loader keeps working, the tool set is unchanged, and only wall time moves.
 *
 * This is that ratchet, modelled on `apps/cli/test/hook-import-graph.test.ts`. It walks the STATIC
 * ESM import graph over SOURCE — type-only imports erase at build time and are excluded, and
 * `await import()` is by definition not a static edge — and pins three things:
 *
 *   - the bootstrap closure size (a ceiling, raised only with a recorded reason);
 *   - that no domain module is on that closure;
 *   - the closure after FIRST DOMAIN USE, measured separately, so making startup cheap by shoving
 *     the same weight into every domain chunk is not a win this ratchet accepts.
 *
 * Unlike the hook ratchet, the walk deliberately STOPS at `@serai/core`. The MCP server is the
 * surface that legitimately uses the whole barrel; counting core's modules here would pin a number
 * that means nothing and moves on every unrelated core change. What matters on this graph is the
 * server's own module count and the exact set of third-party packages a cold start links — which
 * the allowlist below pins directly.
 */

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "..");
const repoRoot = resolve(packageRoot, "..", "..");
const SRC = join(packageRoot, "src");
const ENTRY = join(SRC, "index.ts");
const DOMAIN_MODULE_DIR = join(SRC, "tools");

/**
 * Ceiling on the apps/mcp-server modules the stdio entry links eagerly.
 *
 * Measured, not aspirational: 24 is the exact closure at the commit that introduced this ratchet.
 * A change that pushes it higher has re-fattened server startup and must either make the new edge
 * `await import()` or raise this number IN THE SAME COMMIT with the reason startup genuinely needs
 * it. A genuine reduction should LOWER it so the win cannot silently rot away.
 *
 * 25 -> 28 (A-MCP-SERVER-CONTEXT-LEAVES): server-context.ts was split into three eager leaf
 * modules (json-response, hub-call-input-repair, tool-aliases). The code moved verbatim, so the
 * startup graph parses the same logic in three more files: +3 modules, zero new logic bytes and
 * zero new third-party specifiers (ALLOWED_EXTERNAL_SPECIFIERS is unchanged).
 */
// Owner-grant verification must run synchronously during repository binding,
// before scoped tools can authenticate or hydrate. bypass-grant.ts adds one
// eager module; the assertion below pins that specific security dependency.
// 28 -> 29: memory-evidence-hint.ts, a leaf of four static refusal hints shared by the memory
// tool and the governed invoke path (both eager); no new third-party specifier.
// 29 -> 30 (2026-10-11, train B, #982): tool-contract.ts, a leaf whose only import is
// node:crypto. Tool registration in server-context.ts stamps every listed tool with its identity
// and schema revision, and the bootstrap discovery tools page and refuse stale contracts through
// the same helpers, so the hash runs synchronously at startup and cannot be a dynamic import.
// The tunnel (http.ts) and the lazy tools domain share it; no new third-party specifier.
// PR #987 attaches completed context delivery to the existing stdio writer.
const BOOTSTRAP_MODULE_CEILING = 31;

/**
 * Ceiling on the closure after the first `hub_load_tools(domain)` — the entry plus ONE domain
 * module. Measured worst case: 27 (`skills`, which reaches two modules no other domain does).
 *
 * Measured separately from the bootstrap ceiling on purpose. A "startup optimization" that moves
 * eager weight into a module every domain imports would lower nothing real: the first governed call
 * pays it back immediately. Two numbers make that trade visible instead of hiding it in one total.
 *
 * 28 -> 31 (A-MCP-SERVER-CONTEXT-LEAVES): the same three eager leaf modules, nothing else.
 * 31 -> 32: the same eager memory-evidence-hint.ts leaf counted in the bootstrap ceiling.
 * 32 -> 33: the same eager tool-contract.ts leaf counted in the bootstrap ceiling. Every domain's
 * first-use closure moves by exactly one and the worst case is still `skills`.
 */
const FIRST_DOMAIN_MODULE_CEILING = 34;

/**
 * The COMPLETE set of non-node third-party specifiers the eager graph may link.
 *
 * This is the direction that survives the next surprise: a hot-path module that starts importing a
 * new SDK adds at most one apps/mcp-server module, so the ceilings above would barely twitch while
 * every server start pays that package's resolve+parse+link. `@serai/core` is the hub barrel this
 * surface exists to project; `@serai/core/hook` is the narrow subpath; `zod` is the schema library
 * every tool registration is written in; the `@modelcontextprotocol/sdk/*` entries are the protocol
 * itself. Anything else must be `await import()`ed at its call site, or added here with the reason.
 */
const ALLOWED_EXTERNAL_SPECIFIERS = new Set([
  "@modelcontextprotocol/sdk/server/mcp.js",
  "@modelcontextprotocol/sdk/server/stdio.js",
  // Same installed SDK: serializeMessage supplies the exact JSON-RPC delimiter used by the writer.
  "@modelcontextprotocol/sdk/shared/stdio.js",
  "@modelcontextprotocol/sdk/server/zod-compat.js",
  "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js",
  "@modelcontextprotocol/sdk/types.js",
  "@modelcontextprotocol/sdk/validation/ajv",
  "@serai/core",
  "@serai/core/hook",
  "zod"
]);

/** `proxies` is catalog-hydrated and has no static module; every other domain must have one. */
const STATIC_DOMAINS = HUB_TOOL_DOMAINS.filter((domain) => domain !== PROXY_TOOL_DOMAIN);

interface StaticEdge {
  specifier: string;
  importer: string;
}

/** Comments only — string contents are left alone, so keep the edge regexes anchored. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/**
 * Named-binding lists whose every entry is `type`-prefixed erase completely, exactly like
 * `import type { … }`. Anything else (a default binding, a namespace, a bare value name) is a real
 * runtime edge.
 */
function clauseIsTypeOnly(clause: string): boolean {
  const trimmed = clause.trim();
  if (trimmed.startsWith("type ") || trimmed === "type") return true;
  const braced = /^\{([\s\S]*)\}$/.exec(trimmed);
  if (!braced) return false;
  const bindings = braced[1]!.split(",").map((binding) => binding.trim()).filter(Boolean);
  if (bindings.length === 0) return false;
  return bindings.every((binding) => /^type\s/.test(binding));
}

/** Static `import ... from "x"` / `export ... from "x"` / `import "x"` edges only. */
function staticEdges(source: string, importer: string): StaticEdge[] {
  const clean = stripComments(source);
  const edges: StaticEdge[] = [];
  const fromForm = /(?:^|[\n;}])\s*(?:import|export)\s([^"';]*?)\sfrom\s*["']([^"']+)["']/g;
  for (const match of clean.matchAll(fromForm)) {
    if (clauseIsTypeOnly(match[1]!)) continue;
    edges.push({ specifier: match[2]!, importer });
  }
  const sideEffectForm = /(?:^|[\n;}])\s*import\s*["']([^"']+)["']/g;
  for (const match of clean.matchAll(sideEffectForm)) {
    edges.push({ specifier: match[1]!, importer });
  }
  return edges;
}

function resolveRelative(fromFile: string, specifier: string): string | undefined {
  let candidate = resolve(dirname(fromFile), specifier);
  // NodeNext ESM: source imports carry the emitted .js suffix.
  if (candidate.endsWith(".js")) candidate = `${candidate.slice(0, -3)}.ts`;
  for (const path of [candidate, `${candidate}.ts`, join(candidate, "index.ts")]) {
    if (existsSync(path) && statSync(path).isFile()) return path;
  }
  return undefined;
}

interface Closure {
  modules: Set<string>;
  external: Map<string, string[]>;
  unresolved: StaticEdge[];
  /** First importer that pulled each module in — enough to print A path on failure. */
  arrivedVia: Map<string, string>;
}

/**
 * Walk the eager graph from one or more roots. Multiple roots model "the entry PLUS the one module
 * a first `hub_load_tools(domain)` imports" without pretending that import is static.
 */
function eagerClosure(entries: readonly string[]): Closure {
  const modules = new Set<string>();
  const external = new Map<string, string[]>();
  const unresolved: StaticEdge[] = [];
  const arrivedVia = new Map<string, string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (modules.has(file)) continue;
    modules.add(file);
    if (!file.endsWith(".ts")) continue; // JSON and other assets carry no import edges
    for (const edge of staticEdges(readFileSync(file, "utf8"), file)) {
      if (edge.specifier.startsWith("node:")) continue;
      if (edge.specifier.startsWith(".") || edge.specifier.startsWith("/")) {
        const target = resolveRelative(file, edge.specifier);
        if (target) {
          if (!modules.has(target) && !arrivedVia.has(target)) arrivedVia.set(target, file);
          queue.push(target);
        } else unresolved.push(edge);
        continue;
      }
      const importers = external.get(edge.specifier) ?? [];
      importers.push(relative(repoRoot, edge.importer));
      external.set(edge.specifier, importers);
    }
  }
  return { modules, external, unresolved, arrivedVia };
}

/**
 * Render one importer chain from the entry to `file`, so a failure names the hop that has to become
 * lazy instead of only the destination. Bounded: a cycle in the recorded parents would spin.
 */
function chainTo(closure: Closure, file: string): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = file;
  while (cursor && !seen.has(cursor) && parts.length < 64) {
    seen.add(cursor);
    parts.unshift(relative(repoRoot, cursor));
    cursor = closure.arrivedVia.get(cursor);
  }
  return parts.join(" -> ");
}

function serverModulesOf(closure: Closure): string[] {
  return [...closure.modules].filter((file) => file.startsWith(SRC)).sort();
}

function domainModuleFor(domain: string): string {
  return join(DOMAIN_MODULE_DIR, `${domain}.ts`);
}

const temporaryRoots: string[] = [];

/**
 * A deliberately re-fattened twin of the real shape: `domain-modules.ts` imports one domain
 * STATICALLY (the defect), one through `await import()` (correct), and one as `import type`
 * (erased). Without this the ratchet could pass because the walker never finds anything.
 */
function writeRefattenedFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-mcp-import-graph-"));
  temporaryRoots.push(root);
  const src = join(root, "src");
  mkdirSync(join(src, "tools"), { recursive: true });
  writeFileSync(
    join(src, "index.ts"),
    [
      'import { ensureDomainModule } from "./domain-modules.js";',
      'import type { CoachToolOptions } from "./tools/coach.js";',
      "export function boot(options: CoachToolOptions): Promise<void> {",
      "  return ensureDomainModule(options.domain);",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    join(src, "domain-modules.ts"),
    [
      // The defect this ratchet exists to catch.
      'import { registerMemoryTools } from "./tools/memory.js";',
      "export async function ensureDomainModule(domain: string): Promise<void> {",
      "  if (domain === \"memory\") return registerMemoryTools();",
      '  (await import("./tools/runs.js")).registerRunsTools();',
      "}",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(join(src, "tools", "memory.ts"), "export function registerMemoryTools(): void {}\n", "utf8");
  writeFileSync(join(src, "tools", "runs.ts"), "export function registerRunsTools(): void {}\n", "utf8");
  writeFileSync(join(src, "tools", "coach.ts"), "export interface CoachToolOptions { domain: string }\n", "utf8");
  return root;
}

afterAll(() => {
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});

describe("MCP stdio entry static import graph", () => {
  const closure = eagerClosure([ENTRY]);

  it("walks a real graph (guards every exclusion below against a silently empty walk)", () => {
    expect(existsSync(ENTRY)).toBe(true);
    expect(closure.unresolved).toEqual([]);
    // The bootstrap graph is small but never trivial; a walker that stopped at the entry would make
    // every absence assertion below pass vacuously.
    expect(closure.modules.size).toBeGreaterThan(10);
    // Positive control: external edges are collected at all.
    expect([...closure.external.keys()]).toContain("@serai/core");
    // Positive control: the walk follows relative edges more than one hop deep. index.ts does not
    // name facet-freshness; it arrives through server-context.
    expect(closure.modules.has(join(SRC, "facet-freshness.ts"))).toBe(true);
    expect(closure.modules.has(join(SRC, "bypass-grant.ts"))).toBe(true);
  });

  it("keeps the eager apps/mcp-server closure at or below the measured bootstrap ceiling", () => {
    const modules = serverModulesOf(closure);
    expect(modules.length).toBeGreaterThan(0);
    expect(
      modules.length,
      `The MCP stdio entry now links ${modules.length} apps/mcp-server modules eagerly, above the ` +
        `${BOOTSTRAP_MODULE_CEILING} this ratchet pins. Make the new edge \`await import()\`, or raise ` +
        "BOOTSTRAP_MODULE_CEILING in the same commit with the reason startup genuinely needs them.\n" +
        modules.map((file) => relative(packageRoot, file)).join("\n")
    ).toBeLessThanOrEqual(BOOTSTRAP_MODULE_CEILING);
  });

  it("models every static domain and finds its module on disk", () => {
    // Guards the absence assertion below: a domain whose file were missing would "not be eager"
    // for entirely the wrong reason.
    expect(STATIC_DOMAINS.length).toBe(HUB_TOOL_DOMAINS.length - 1);
    expect(STATIC_DOMAINS).not.toContain(PROXY_TOOL_DOMAIN);
    const missing = STATIC_DOMAINS.filter((domain) => !existsSync(domainModuleFor(domain)));
    expect(missing).toEqual([]);
  });

  it("keeps every domain module off the eager graph, bootstrap domains included", () => {
    const eager = STATIC_DOMAINS.filter((domain) => closure.modules.has(domainModuleFor(domain)));
    expect(
      eager.map((domain) => `${domain}: ${chainTo(closure, domainModuleFor(domain))}`),
      "A tool domain module is on the MCP startup graph. Every domain — including the seven " +
        "bootstrap domains, which are imported through `await ensureDomainModule(domain)` at " +
        "startup and are still NOT static edges — must be reached through the dynamic loader in " +
        "src/domain-modules.ts, or the server parses that domain's whole tool surface on every start."
    ).toEqual([]);
    // The bootstrap domains are the tempting ones to "just import": startup awaits them anyway.
    for (const domain of BOOTSTRAP_DOMAINS) {
      expect(closure.modules.has(domainModuleFor(domain)), `${domain} must stay dynamic`).toBe(false);
    }
  });

  it.each(STATIC_DOMAINS)("keeps first use of the %s domain at or below the measured ceiling", (domain) => {
    const withDomain = eagerClosure([ENTRY, domainModuleFor(domain)]);
    expect(withDomain.unresolved).toEqual([]);
    // Non-vacuous: the domain module itself is in its own first-use closure.
    expect(withDomain.modules.has(domainModuleFor(domain))).toBe(true);
    const modules = serverModulesOf(withDomain);
    expect(
      modules.length,
      `First use of the ${domain} domain links ${modules.length} apps/mcp-server modules, above the ` +
        `${FIRST_DOMAIN_MODULE_CEILING} this ratchet pins. Raise FIRST_DOMAIN_MODULE_CEILING in the ` +
        "same commit with the reason, or keep the new edge out of the domain module."
    ).toBeLessThanOrEqual(FIRST_DOMAIN_MODULE_CEILING);
    // Strictly larger: the previous test proved no domain module is eager, so first use always
    // adds at least the domain module itself. An equal count would mean the walker silently
    // dropped the extra root and every first-use ceiling was measuring bootstrap again.
    expect(modules.length).toBeGreaterThan(serverModulesOf(closure).length);
  });

  it("links no third-party package outside the allowlist", () => {
    const unexpected = [...closure.external.keys()]
      .filter((specifier) => !ALLOWED_EXTERNAL_SPECIFIERS.has(specifier))
      .sort();
    expect(
      unexpected.map((specifier) => `${specifier} <- ${[...new Set(closure.external.get(specifier) ?? [])].join(", ")}`),
      "New third-party dependency on the MCP startup graph. Every server start pays this package's " +
        "resolve+parse+link: make the call site an `await import()`, or add the specifier to " +
        "ALLOWED_EXTERNAL_SPECIFIERS with the reason startup needs it."
    ).toEqual([]);
    // The allowlist must not outlive its entries either: a stale name would silently permit a
    // package nobody imports any more (and hide the next one that reuses the slot).
    const linked = new Set(closure.external.keys());
    expect([...ALLOWED_EXTERNAL_SPECIFIERS].filter((specifier) => !linked.has(specifier))).toEqual([]);
  });
});

describe("eagerClosure (the ratchet's teeth)", () => {
  const fixtureRoot = writeRefattenedFixture();
  const fixtureSrc = join(fixtureRoot, "src");
  const fixture = eagerClosure([join(fixtureSrc, "index.ts")]);

  it("catches a domain module re-attached by a plain static import", () => {
    expect(fixture.unresolved).toEqual([]);
    expect(fixture.modules.has(join(fixtureSrc, "tools", "memory.ts"))).toBe(true);
    expect(chainTo(fixture, join(fixtureSrc, "tools", "memory.ts"))).toMatch(
      /index\.ts -> .*domain-modules\.ts -> .*tools\/memory\.ts$/
    );
  });

  it("does not count an `await import()` target as an eager edge", () => {
    expect(fixture.modules.has(join(fixtureSrc, "tools", "runs.ts"))).toBe(false);
  });

  it("does not count a type-only import as an eager edge", () => {
    expect(fixture.modules.has(join(fixtureSrc, "tools", "coach.ts"))).toBe(false);
  });

  it.each([
    ["type-only default form", 'import type { A } from "./x.js";', 0],
    ["all-bindings-type form", 'import { type A, type B } from "./x.js";', 0],
    ["mixed value and type form", 'import { type A, b } from "./x.js";', 1],
    ["namespace form", 'import * as everything from "./x.js";', 1],
    ["side-effect form", 'import "./x.js";', 1],
    ["re-export form", 'export { a } from "./x.js";', 1],
    ["commented-out form", '// import { a } from "./x.js";', 0],
    ["block-commented form", '/* import { a } from "./x.js"; */', 0]
  ])("classifies the %s", (_label, source, expected) => {
    expect(staticEdges(source, "fixture.ts")).toHaveLength(expected);
  });

  it("reports an unresolvable relative edge instead of dropping it", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-mcp-import-graph-missing-"));
    temporaryRoots.push(root);
    writeFileSync(join(root, "entry.ts"), 'import { gone } from "./gone.js";\nexport { gone };\n', "utf8");
    const broken = eagerClosure([join(root, "entry.ts")]);
    expect(broken.unresolved.map((edge) => edge.specifier)).toEqual(["./gone.js"]);
  });

  it("returns only the roots for an entry with no edges at all", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-mcp-import-graph-empty-"));
    temporaryRoots.push(root);
    writeFileSync(join(root, "entry.ts"), "export const nothing = 1;\n", "utf8");
    const empty = eagerClosure([join(root, "entry.ts")]);
    expect([...empty.modules]).toEqual([join(root, "entry.ts")]);
    expect([...empty.external.keys()]).toEqual([]);
  });
});
