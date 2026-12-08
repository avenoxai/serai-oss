import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Every `hub` verb (status, context, receipts, help, `commands --json`, …) starts by linking the
 * STATIC import graph of `src/index.ts`. Verb-specific weight belongs behind the dispatch arm that
 * needs it, as an `await import()`, so the other verbs never pay to resolve, parse and link it.
 *
 * This walks that static graph over source (type-only imports erase; `await import()` is not a
 * static edge), staying inside apps/cli and recording every bare specifier it reaches, and pins:
 * the MCP client SDK and the `@serai/bench` barrel are not on it (C-OPT-cli-lazy-mcp-bench), no
 * handlers/* module is on it at all (C-CLI-lazy-handler-modules), every handler the entry loads at
 * dispatch exists and exports the name the entry calls, and the apps/cli module count does not
 * grow back.
 */

const here = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(here, "..");
const repoRoot = resolve(cliRoot, "..", "..");
const CLI_SRC = join(cliRoot, "src");
const ENTRY = join(CLI_SRC, "index.ts");
const MCP_SDK_PREFIX = "@modelcontextprotocol/sdk";
const BENCH_PACKAGE = "@serai/bench";
const LAZY_BENCH_HANDLERS = ["bench-candidate", "bench-cycle", "bench"] as const;

/**
 * apps/cli source modules on the static boot closure of src/index.ts. Ratchet: lower it when a
 * change moves more verb weight behind dispatch, never raise it without the reason a boot path
 * genuinely needs the module.
 * 180 → 166 (2026-10-03, night-1002 C-OPT-cli-lazy-mcp-bench): the three bench handlers and the
 * eleven bench/* helpers only they reach moved behind bench-verb dispatch.
 * 166 → 84 (2026-10-03, night-1002 C-CLI-lazy-handler-modules): every remaining handler (61) and
 * the 24 modules only handlers reach load at dispatch; two leaf modules (store-flush-finalization,
 * sync-triage-help) carry what the entry needs before dispatch, and the MCP adapter registration
 * the extensions handler used to bring in is a direct side-effect import of the entry.
 * Train-11 rebase: 83 modules, with all 55 remaining tip handler modules behind dispatch
 * and its production latency-telemetry leaf at boot. The earlier counts describe the unit base.
 * 83 -> 85 (night-1002 train 13, C-OPT-prompt-hook-import-scan): installed-skill-paths.ts and
 * skill-roots.ts are verbatim splits out of import-scan.ts and onboard.ts, which re-export them; the
 * moved code was already boot-reachable, only two module boundaries were added.
 */
// 85 -> 87 (2026-10-09): two dependency-light state leaves defer runtime construction
// until the executable has parsed its filesystem root. Library consumers retain fixture setup.
// PR #987 completes context stdout and records its emitted delivery at the executable boundary.
// 89 -> 90 (2026-10-13 integration, #1116): hook-flag-schema is a dependency-free split of
// existing full Hub.flags metadata, required while the entry class defines its flags. The
// measured baseline-to-candidate graph adds only this leaf; no verb-specific module moved to boot.
// 90 -> 91 (2026-10-18 train C, #1486): the boot-linked doctor census reports fleet owner leases.
// Its pure claim validation and status live in fleet-owner-claim.ts, whose only apps/cli edge is the
// already-boot cli-validators.ts; the lease mutations and fleet-supervisor stay behind fleet dispatch.
const CLI_BOOT_MODULE_CEILING = 91;
const CLI_HOOK_SCHEMA_MODULE = join(CLI_SRC, "hook-flag-schema.ts");
const CLI_FLEET_OWNER_CLAIM_MODULE = join(CLI_SRC, "fleet-owner-claim.ts");
const CLI_CONTEXT_DELIVERY_MODULES = ["harness-context-delivery.ts", "dispatch/context-frame-output.ts"].map(name => join(CLI_SRC, name));
const CLI_ENTRY_STATE_MODULES = ["cli-entry-state.ts", "runtime-entry-state.ts"].map(name => join(CLI_SRC, name));

interface Closure {
  modules: Set<string>;
  external: Map<string, string[]>;
  unresolved: string[];
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function clauseIsTypeOnly(clause: string): boolean {
  const trimmed = clause.trim();
  if (trimmed.startsWith("type ") || trimmed === "type") return true;
  const braced = /^\{([\s\S]*)\}$/.exec(trimmed);
  if (!braced) return false;
  const bindings = braced[1]!.split(",").map((binding) => binding.trim()).filter(Boolean);
  return bindings.length > 0 && bindings.every((binding) => /^type\s/.test(binding));
}

function staticSpecifiers(source: string): string[] {
  const clean = stripComments(source);
  const specifiers: string[] = [];
  for (const match of clean.matchAll(/(?:^|[\n;}])\s*(?:import|export)\s([^"';]*?)\sfrom\s*["']([^"']+)["']/g)) {
    if (!clauseIsTypeOnly(match[1]!)) specifiers.push(match[2]!);
  }
  for (const match of clean.matchAll(/(?:^|[\n;}])\s*import\s*["']([^"']+)["']/g)) specifiers.push(match[1]!);
  return specifiers;
}

function dynamicSpecifiers(source: string): string[] {
  return [...stripComments(source).matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1]!);
}

function resolveRelative(fromFile: string, specifier: string): string | undefined {
  let candidate = resolve(dirname(fromFile), specifier);
  if (candidate.endsWith(".js")) candidate = `${candidate.slice(0, -3)}.ts`;
  for (const path of [candidate, `${candidate}.ts`, join(candidate, "index.ts")]) {
    if (existsSync(path) && statSync(path).isFile()) return path;
  }
  return undefined;
}

function bootClosure(entry: string): Closure {
  const modules = new Set<string>();
  const external = new Map<string, string[]>();
  const unresolved: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (modules.has(file)) continue;
    modules.add(file);
    if (!file.endsWith(".ts")) continue;
    for (const specifier of staticSpecifiers(readFileSync(file, "utf8"))) {
      if (specifier.startsWith("node:")) continue;
      if (specifier.startsWith(".") || specifier.startsWith("/")) {
        const target = resolveRelative(file, specifier);
        if (target) queue.push(target);
        else unresolved.push(`${relative(repoRoot, file)} -> ${specifier}`);
        continue;
      }
      const importers = external.get(specifier) ?? [];
      importers.push(relative(repoRoot, file));
      external.set(specifier, importers);
    }
  }
  return { modules, external, unresolved };
}

function cliModules(closure: Closure): string[] {
  return [...closure.modules].filter((file) => file.startsWith(CLI_SRC + sep)).map((file) => relative(cliRoot, file)).sort();
}

describe("hub CLI boot static import graph", () => {
  const closure = bootClosure(ENTRY);

  it("walks a real graph", () => {
    expect(closure.unresolved).toEqual([]);
    expect(cliModules(closure).length).toBeGreaterThan(50);
    // Positive controls: the core barrel and oclif are boot edges, so externals are being collected.
    expect([...closure.external.keys()]).toEqual(expect.arrayContaining(["@serai/core", "@oclif/core"]));
    expect(closure.modules.has(join(CLI_SRC, "runtime-store.ts"))).toBe(true);
  });

  it("links neither the MCP client SDK nor the @serai/bench barrel at boot", () => {
    const banned = [...closure.external.keys()]
      .filter((specifier) => specifier.startsWith(MCP_SDK_PREFIX) || specifier === BENCH_PACKAGE || specifier.startsWith(`${BENCH_PACKAGE}/`))
      .map((specifier) => `${specifier} <- ${[...new Set(closure.external.get(specifier))].join(", ")}`);
    expect(banned).toEqual([]);
  });

  it("keeps the bench handlers and their bench/* helpers off the boot graph", () => {
    const modules = cliModules(closure).map(module => resolve(cliRoot, module));
    expect(modules.filter((path) => /^src\/handlers\/bench[^/]*\.ts$/.test(path))).toEqual([]);
    // The tip split production telemetry from benchmark scenarios; only telemetry belongs at boot.
    expect(modules.filter((path) => path.startsWith("src/bench/") && path !== "src/bench/latency-telemetry.ts")).toEqual([]);
  });

  it("keeps every handlers/* module off the boot graph", () => {
    expect(cliModules(closure).filter((path) => path.startsWith("src/handlers/"))).toEqual([]);
  });

  it("still registers the CLI MCP connection adapter at boot", () => {
    // The registration is a module side effect; losing it would silently drop live MCP discovery.
    expect(closure.modules.has(join(CLI_SRC, "mcp-client-adapter.ts"))).toBe(true);
    expect(readFileSync(join(CLI_SRC, "mcp-client-adapter.ts"), "utf8")).toMatch(/^registerMcpConnectionAdapter\(/m);
  });

  it("loads only real handler exports at dispatch (no orphaned or misspelled verb)", () => {
    const source = stripComments(readFileSync(ENTRY, "utf8"));
    const calls = [...source.matchAll(/\(await import\("(\.\/handlers\/[^"]+)"\)\)\.([A-Za-z_$][\w$]*)/g)]
      .map((match) => ({ specifier: match[1]!, name: match[2]! }));
    expect(calls.length).toBeGreaterThan(90);
    const missing = calls.filter(({ specifier, name }) => {
      const file = resolveRelative(ENTRY, specifier);
      if (!file) return true;
      return !new RegExp(`export\\s+(?:async\\s+)?(?:function|const|class)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b`).test(readFileSync(file, "utf8"));
    });
    expect(missing).toEqual([]);
  });

  it("still dispatches every bench verb to its handler through a dynamic import", () => {
    const dynamic = new Set(dynamicSpecifiers(readFileSync(ENTRY, "utf8")));
    for (const handler of LAZY_BENCH_HANDLERS) {
      const specifier = `./handlers/${handler}.js`;
      expect(dynamic.has(specifier), `${specifier} must be imported at dispatch`).toBe(true);
      expect(resolveRelative(ENTRY, specifier), `${specifier} must resolve`).toBeDefined();
    }
    // One source for the L2 agent defaults: the bench barrel itself, loaded at bench dispatch.
    expect(dynamic.has(BENCH_PACKAGE)).toBe(true);
  });

  it("keeps governed invocation failure projection off boot and available at use", () => {
    expect(closure.modules.has(join(CLI_SRC, "failure-projection.ts"))).toBe(false);
    expect(dynamicSpecifiers(readFileSync(ENTRY, "utf8"))).toContain("./failure-projection.js");
  });

  it("attributes the 87 to 89 step solely to executable context emission and frame output", () => {
    const modules = cliModules(closure).map(module => resolve(cliRoot, module))
      .filter(module => module !== CLI_HOOK_SCHEMA_MODULE && module !== CLI_FLEET_OWNER_CLAIM_MODULE);
    const before = modules.filter(module => !CLI_CONTEXT_DELIVERY_MODULES.includes(module));
    expect(before).toHaveLength(87);
    expect(modules).toHaveLength(89);
    expect(modules.filter(module => !before.includes(module)).sort()).toEqual([...CLI_CONTEXT_DELIVERY_MODULES].sort());
  });

  it("attributes the 85 to 87 step only to the two executable state leaves", () => {
    const modules = cliModules(closure).map(module => resolve(cliRoot, module))
      .filter(module => module !== CLI_HOOK_SCHEMA_MODULE && module !== CLI_FLEET_OWNER_CLAIM_MODULE && !CLI_CONTEXT_DELIVERY_MODULES.includes(module));
    expect(modules.filter(module => !CLI_ENTRY_STATE_MODULES.includes(module))).toHaveLength(85);
    for (const leaf of CLI_ENTRY_STATE_MODULES) expect(modules).toContain(leaf);
    const leafGraph = bootClosure(CLI_ENTRY_STATE_MODULES[0]!);
    expect(cliModules(leafGraph).map(module => resolve(cliRoot, module)).sort()).toEqual([...CLI_ENTRY_STATE_MODULES].sort());
    expect(leafGraph.unresolved).toEqual([]);
    expect([...leafGraph.external.keys()]).toEqual([]);
  });

  it("attributes the 89 to 90 step only to the shared hook flag schema leaf", () => {
    const modules = cliModules(closure).map(module => resolve(cliRoot, module)).filter(module => module !== CLI_FLEET_OWNER_CLAIM_MODULE);
    expect(modules.filter(module => module !== CLI_HOOK_SCHEMA_MODULE)).toHaveLength(89);
    expect(modules).toHaveLength(90);
    expect(modules).toContain(CLI_HOOK_SCHEMA_MODULE);
    const schemaSource = readFileSync(CLI_HOOK_SCHEMA_MODULE, "utf8");
    expect(staticSpecifiers(schemaSource)).toEqual([]);
    expect(dynamicSpecifiers(schemaSource)).toEqual([]);
    const leafGraph = bootClosure(CLI_HOOK_SCHEMA_MODULE);
    expect([...leafGraph.modules]).toEqual([CLI_HOOK_SCHEMA_MODULE]);
    expect(leafGraph.unresolved).toEqual([]);
    expect([...leafGraph.external.keys()]).toEqual([]);
  });

  it("attributes the 90 to 91 step only to the fleet owner claim status leaf", () => {
    const modules = cliModules(closure).map(module => resolve(cliRoot, module));
    expect(modules.filter(module => module !== CLI_FLEET_OWNER_CLAIM_MODULE)).toHaveLength(90);
    expect(modules).toHaveLength(91);
    expect(modules).toContain(CLI_FLEET_OWNER_CLAIM_MODULE);
    const leafSource = readFileSync(CLI_FLEET_OWNER_CLAIM_MODULE, "utf8");
    expect(staticSpecifiers(leafSource).sort()).toEqual(["./cli-validators.js", "node:path"]);
    expect(dynamicSpecifiers(leafSource)).toEqual([]);
    // The lease mutations and the fleet manifest machinery they need stay off the boot graph.
    for (const name of ["fleet-owner-lease.ts", "fleet-supervisor.ts"]) expect(modules).not.toContain(join(CLI_SRC, name));
    const leafGraph = bootClosure(CLI_FLEET_OWNER_CLAIM_MODULE);
    expect(leafGraph.unresolved).toEqual([]);
    const leafModules = cliModules(leafGraph).map(module => resolve(cliRoot, module));
    expect(leafModules.filter(module => module !== CLI_FLEET_OWNER_CLAIM_MODULE && !modules.includes(module))).toEqual([]);
  });

  it("keeps the apps/cli boot module count at or below the measured ceiling", () => {
    const count = cliModules(closure).length;
    expect(
      count,
      `hub boot now links ${count} apps/cli modules statically, above the ${CLI_BOOT_MODULE_CEILING} this ` +
        "ratchet pins. Move the new verb-specific edge behind an `await import()` in its dispatch arm."
    ).toBeLessThanOrEqual(CLI_BOOT_MODULE_CEILING);
  });
});
