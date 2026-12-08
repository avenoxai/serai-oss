import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The slim hook entrypoint's whole reason to exist is that a PreToolUse/PostToolUse process
 * must NOT load the full command graph. `hub-hook.ts` says so in its own docstring, and the
 * hook bundle is built from it — but the guarantee was only a comment, and two single-use
 * static imports had quietly re-attached the connect/wire/onboard subsystem and the FULL
 * `@serai/core` barrel to every governed tool call (the narrow `@serai/core/hook` subpath was
 * being loaded on top of the barrel it exists to avoid).
 *
 * This is the ratchet. It walks the STATIC ESM import graph from the slim entry over source
 * (type-only imports erase at build time and are excluded; `await import()` is by definition
 * not a static edge) and asserts the eager closure never reaches the barrel. Anything a hook
 * genuinely needs from core comes through `@serai/core/hook`; anything else must be lazy.
 *
 * The walk deliberately CROSSES the package boundary into `packages/core/src/hook.ts`.
 * Stopping at the specifier would leave the guarantee half-enforced: a barrel re-export added
 * on core's side of that subpath — the very file this ratchet's fix had to edit to add hook
 * exports — would put the whole `@serai/core` graph back on every hook fire while every
 * apps/cli-only assertion stayed green.
 *
 * Crossing that boundary is also what exposed the SECOND generation of this defect (FW-F1):
 * avoiding the barrel is necessary but not sufficient. `@serai/core/hook` itself was reaching the
 * Supabase Postgres client and the MCP client SDK through four long chains, all of them for pure
 * helpers that merely happened to live in a heavy module:
 *
 *   hook -> store/hydration        -> supabase/runtime-config      (`@supabase/supabase-js`)
 *   hook -> scratchpad             -> supabase/row-mappers         (a sha256 → UUID fold)
 *   hook -> harness -> context-stats -> supabase/refresh-config     (an env-int read)
 *   hook -> harness -> retrieval -> retrieval/local-vector-scorer -> supabase/retrieval-embeddings
 *   hook -> store/in-memory -> acp -> tool-router -> …             (`@modelcontextprotocol/sdk`)
 *
 * So the bans below are on the DESTINATIONS, not on any one hop: a hook process never opens a
 * Postgres connection and never speaks MCP, so neither library may be on its eager closure no
 * matter which intermediate module re-attaches it. The module-count ceiling backstops the rest —
 * it catches re-fattening that lands on modules nobody thought to name.
 */

const here = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(here, "..");
const repoRoot = resolve(cliRoot, "..", "..");
const ENTRY = join(cliRoot, "src", "hub-hook.ts");

/** The package barrel. `@serai/core/hook` is the sanctioned narrow subpath and is NOT this. */
const CORE_BARREL = "@serai/core";
const CORE_SRC = join(repoRoot, "packages", "core", "src");
/** The barrel's own source module: reaching it from the hook subpath is the same defect. */
const CORE_BARREL_SOURCE = join(CORE_SRC, "index.ts");
const CORE_TUNING_VALIDATE_SOURCE = join(CORE_SRC, "tuning", "validate.ts");
const CORE_HASH_LEAF_SOURCE = join(CORE_SRC, "ids.ts");
const CORE_RECEIPT_SOURCE = join(CORE_SRC, "receipt.ts");
const CORE_DIAGNOSTICS_REDACTION_SOURCE = join(CORE_SRC, "diagnostics-redaction.ts");
const CORE_SECRET_PATTERNS_SOURCE = join(CORE_SRC, "secret-patterns.ts");
const CORE_OBSERVATION_ADMISSION_SOURCE = join(CORE_SRC, "skill-forge", "observation-admission.ts");
/** LOAD-REGRESSION-0925 F2 lagging-store session closeout overlay. */
const CORE_SESSION_CLOSEOUT_OVERLAY_SOURCE = join(CORE_SRC, "session-closeout-overlay.ts");
/** A-HENF-1 split of harness-enforcement.ts (renderers, hub-outage classifier), the 255 → 257 step. */
const CORE_HARNESS_ENFORCEMENT_SOURCE = join(CORE_SRC, "harness-enforcement.ts");
const CORE_HARNESS_HOOK_OUTPUT_SOURCE = join(CORE_SRC, "harness-hook-output.ts");
const CORE_HARNESS_HUB_OUTAGE_SOURCE = join(CORE_SRC, "harness-hub-outage.ts");
const CORE_AGENT_TEMPLATE_MANIFEST_SOURCE = join(CORE_SRC, "agent-templates", "manifest.ts");
/** A-DELEG-WATCH-EXTRACT shared dialogue predicates, the 250 → 251 leaf-only step. */
const CORE_DELEGATION_MESSAGES_INTERNAL_SOURCE = join(CORE_SRC, "delegation-messages-internal.ts");
const CORE_DELEGATION_WATCH_SOURCE = join(CORE_SRC, "delegation-watch.ts");
const CORE_MEM0_SPLIT_SOURCES = [
  "protocol",
  "credentials",
  "offload",
  "import"
].map((module) => join(CORE_SRC, "mem0", `${module}.ts`));
/** A-FLEET-LANES-SPLIT leaves behind the fleet-lanes.ts barrel, the 255 → 257 step. */
const CORE_FLEET_LANES_SPLIT_SOURCES = ["claims", "completion-contract"].map((module) => join(CORE_SRC, "fleet-lanes", `${module}.ts`));
/** A-STORE-4 split of store/mirror.ts, the 257 → 260 step. */
const CORE_MIRROR_SOURCE = join(CORE_SRC, "store", "mirror.ts");
const CORE_MIRROR_SPLIT_SOURCES = [
  "mirror-closeout-evidence",
  "mirror-failure-search-outbox",
  "mirror-outbox-primitives"
].map((module) => join(CORE_SRC, "store", `${module}.ts`));
/** A-RET-1 split of retrieval/engine.ts (pure scorers, admission/dedupe), the 260 → 262 step. */
const CORE_RETRIEVAL_ENGINE_SOURCE = join(CORE_SRC, "retrieval", "engine.ts");
const CORE_RETRIEVAL_SPLIT_SOURCES = ["scoring", "admission"].map((module) => join(CORE_SRC, "retrieval", `${module}.ts`));
// 262 → 263: the extensions catalog/MCP split leaves one shared leaf (slugify + scoped) on the graph.
const CORE_EXTENSIONS_SHARED_SOURCE = join(CORE_SRC, "extensions", "shared.ts");
const CORE_AGENT_SURFACES_SOURCE = join(CORE_SRC, "agent-surfaces.ts");
const CORE_TASK_DEPENDENCIES_SOURCE = join(CORE_SRC, "task-dependencies.ts");
const CORE_RUN_RECOVERY_SOURCE = join(CORE_SRC, "run-recovery.ts");
const CORE_PROMPT_TOKEN_BUDGETS_SOURCE = join(CORE_SRC, "prompt-token-budgets.ts");
const CORE_QUESTION_PACK_SOURCES = [join(CORE_SRC, "attention-order.ts"), join(CORE_SRC, "delegation-question-packs.ts")];
const CORE_SCHEDULER_SOURCE = join(CORE_SRC, "scheduler.ts");
const CORE_SCHEDULER_ADAPTER_SOURCE = join(CORE_SRC, "store", "scheduler-adapter.ts");
const CORE_EXTENSIONS_DIR = join(CORE_SRC, "extensions") + sep;
const CORE_EMISSION_DELTA_SOURCES = [
  join(CORE_SRC, "emission", "finalizer.ts"),
  join(CORE_SRC, "emission", "owned-data.ts"),
  join(CORE_SRC, "emission", "profiles.ts"),
  join(CORE_SRC, "tuning", "knobs", "emission.ts")
] as const;
/** The Supabase runtime backend. A hook decides from the local mirror; it never opens a client. */
const CORE_SUPABASE_DIR = join(CORE_SRC, "supabase") + sep;
const SUPABASE_CLIENT = "@supabase/supabase-js";
/** Every `@modelcontextprotocol/sdk/...` subpath is one specifier family. */
const MCP_SDK_PREFIX = "@modelcontextprotocol/";

/**
 * The COMPLETE set of non-node third-party specifiers the slim graph is allowed to link eagerly.
 *
 * The two bans above name the libraries that were actually on the graph; this is the other
 * direction, and it is the one that survives the next surprise: a hot-path module that starts
 * importing some new SDK adds zero packages/core modules, so neither the named bans nor the module
 * ceiling would notice, while every hook fire pays that package's parse+link cost.
 *
 * `@serai/core/hook` is the sanctioned narrow subpath. `yaml` is the frontmatter/recipe/agent-
 * template parser — the skill and harness surfaces a hook decision genuinely reads. Anything else
 * must either be `await import()`ed at its call site or be added here deliberately, with the reason.
 */
const ALLOWED_EXTERNAL_SPECIFIERS = new Set(["@serai/core/hook", "yaml"]);

/**
 * Ceiling on the packages/core modules the slim entry links eagerly.
 *
 * Measured, not aspirational: this is exactly the count after the FW-F1 cuts (down from 288).
 * It is a RATCHET — a change that pushes the closure above it has re-fattened the hot path and
 * must either be made lazy or be justified out loud by raising this number in the same commit.
 * Genuine reductions should LOWER it, so the win cannot silently rot away.
 *
 * 246 → 247 (2026-09-07): SKR-17 routed the SessionStart prewarm skill line through the core
 * `renderSkillHintLines` renderer (`packages/core/src/context/skill-hints.ts`), so that module is
 * now a legitimate hot-path edge — SessionStart renders hints on every session.
 */
// One dependency-light module owns the invocation plan and defensive tuning clone. Keeping it
// separate prevents the slim host from open-coding consumer predicates or freezing store values.
// 248 → 252 (2026-09-13): the exact-emission boundary adds the pure finalizer,
// private descriptor-safe capture, server-profile accessor, and emission-knob registry.
// 252 → 253: the mirror admits hook observations through the bounded pure validation helper.
// Its only runtime dependency is the already-reached receipt helper; no backend is introduced.
// The manifest pins all five added paths; the runner split below reduces the unrelated base to 241.
// B-CORE-hook-graph-janitor (2026-10-03) moved schedule execution behind the scheduler runner
// registry. The slim hook retains schedule CRUD and due-time math, but no longer links the runner,
// janitor, or data-lifecycle implementation through scheduler execution.
// PR #342 (2026-10-04) then took scheduler.ts itself off: the stores dispatch through the
// dependency-free store/scheduler-adapter.ts, one module in for one out, so the count is unchanged.
// LOAD-REGRESSION-0925 F2: `session-closeout-overlay.ts`, the lagging-store
// session overlay the Stop/PreCompact observed-evidence read unions. The hook needs it on the hot
// path: the installed Stop reads the overlay before it evaluates, `store/mirror.ts` projects outbox
// and drain-sidecar rows through it, and `harness.ts` / `host-integration.ts` union it. It is a
// leaf (type-only imports), so the raise is exactly one module; the attribution test below pins that.
// 255 → 257 (2026-10-03, night-1002 A-HENF-1): the pure per-surface wire-format renderers
// (`harness-hook-output.ts`) and the fail-closed hub-outage classifier (`harness-hub-outage.ts`)
// moved out of harness-enforcement.ts. Both bodies were already on the hot path and moved verbatim,
// so the split adds two module boundaries and no new logic or third-party edge. Each leaf only
// `import type`s back into harness-enforcement.ts (no ESM cycle); the attribution test below pins
// the count and that.
// 257 → 258 (2026-10-03, night-1002 A-TEMPLATES-MANIFEST): the portable agent-template
// manifest contract moved out of the store lifecycle module. `store/in-memory.ts` legitimately
// reaches both halves, and the new contract module introduces no further eager dependency.
// 258 → 250 (2026-10-03, night-1002 B-CORE-hook-graph-janitor): the verified
// scheduler/expiry/provenance/orphan cuts remove eight eager modules; tip-side splits remain.
// 250 → 251 (2026-10-03, A-DELEG-WATCH-EXTRACT): dialogue and the extracted CLI read side
// share two pure scope/status predicates through delegation-messages-internal.ts. The leaf costs
// exactly one eager module while keeping the delegation-watch.ts read side unreachable.
// 251 → 255 (2026-10-03, A-MEM0-1): four pure modules behind the mem0 barrel; no new runtime deps.
// 255 → 257 (2026-10-03, A-FLEET-LANES-SPLIT): claim matching and the completion contract moved out of
// fleet-lanes.ts into two leaves behind it. The bodies were already on the hot path and moved verbatim;
// neither leaf runtime-imports fleet-lanes.ts (no ESM cycle) and no third-party edge is added.
// 257 → 260 (2026-10-03, A-STORE-4): pure split of store/mirror.ts. The closeout-evidence family
// and the failure-search outbox moved verbatim into sibling modules, and the four helpers both
// share with the main outbox moved into a leaf, so neither needs a runtime edge back into
// mirror.ts. Every byte was already on the hot path; no new logic or third-party edge.
// 260 → 262 (2026-10-03, night-1002 A-RET-1): pure split of retrieval/engine.ts. The stateless
// ranking primitives (authority demotion, anchor/IDF/lexical/semantic/polarity scoring, RRF and
// min-max fusion, autocut, the recency percentile) moved verbatim to retrieval/scoring.ts and the
// admission gates plus near-duplicate memory suppression to retrieval/admission.ts. engine.ts was
// already eager (hook -> harness -> retrieval) and keeps its cache, knob constants and budget walk;
// both leaves import it for types only, so the step adds two module boundaries and no logic or
// third-party edge.
// 262 → 263 (2026-10-03, night-1002 A-EXT-MCP-SPLIT): extensions.ts kept only the catalog,
// install, binding, readiness and activation half that the store adapters put on this graph; the
// MCP-connection half (adapter registry, credential refs, tool sync and passthrough discovery, risk
// pins: ~1,380 lines) moved to extensions/mcp-*.ts, which no hook path reaches. The two helpers both
// halves share (slugify, scoped) moved to the leaf `extensions/shared.ts` (type-only imports), the
// only module the split adds here; the attribution test below pins that and that no
// extensions/mcp-*.ts module is reached.
// The dependency-free agent-surface registry is shared with the hook validator so the full domain
// has one authority; the attributed leaf below is the sole 263 -> 264 increase.
// 264 → 265 (2026-10-03, night-1002 Orvant harvest C3): validateRecipeManifest now rejects cyclic,
// self-referencing, duplicate and dangling declared task dependencies through the pure leaf
// `task-dependencies.ts` (no imports). recipes.ts was already on this graph, so the leaf is the sole
// increase; the attribution test below pins that it links nothing else.
// 265 → 266 (2026-10-03, night-1002 Orvant harvest C6): buildDiagnosticsBundle attaches deterministic
// recovery advice from `run-recovery.ts`. diagnostics.ts was already on this graph and the new module
// links only receipt.ts and diagnostics-redaction.ts, both already here, so it is the sole increase.
// 266 → 268 (2026-10-04, night-1002 Orvant harvest C5): scoped question packs and the shared attention
// ordering live in `delegation-question-packs.ts` and `attention-order.ts`. delegation-messages.ts, fleet.ts and
// attention.ts were already on this graph and now build their read models through those two modules, which link
// only modules already here; the attribution test below pins that they are the sole increase.
// 268 → 269 (2026-10-04, night-1002, PR #328): the prompt token caps that harness.ts and
// context/skill-hints.ts each declared now come from one leaf, `prompt-token-budgets.ts` (no imports), so the
// two cannot drift. Both importers were already on this graph; the attribution test below pins that the leaf is
// the sole increase and links nothing.
// 269 -> 271 (2026-10-09): repository SQLite selection and immutable imported genesis
// must be available before hook runtime construction/replay. Both leaves reach only existing
// modules and Node built-ins; the attribution below keeps prior steps exact.
// 271 -> 272: synchronous local-store writes must validate requested CAS/enforcement before
// projections or receipts change. store/schema-compatibility.ts is a type-only-import leaf;
// the attribution below pins the single new module and forbids any runtime dependency.
// 272 -> 273 (2026-10-10, durable-work): workflow task claims and terminal writes refuse a
// partial or clock-ahead lease before writing. They share the pure claim classifier with the
// passive schedule planner and the public lease readout; workflow-runs.ts links only that leaf
// (it reaches iso-instant.ts, already here), never the readout module.
// PR #987: lifecycle context delivery and read validation require four existing pure mechanisms.
const CORE_MODULE_CEILING = 277;
const CORE_CONTEXT_DELIVERY_SOURCES = [
  "bench-trace/measure.ts", "context/continuation.ts", "context/delivery.ts", "context/read-requirements.ts"
].map(name => join(CORE_SRC, name));
const CORE_SQLITE_AUTHORITY_SOURCES = ["local-authority", "sqlite-import-base"]
  .map(module => join(CORE_SRC, "store", `${module}.ts`));
const CORE_SCHEMA_COMPATIBILITY_SOURCE = join(CORE_SRC, "store", "schema-compatibility.ts");
const CORE_WORKFLOW_LEASE_CLAIM_SOURCE = join(CORE_SRC, "decisions", "workflow-lease-claim.ts");

/**
 * Cross-package specifiers the walk follows into SOURCE instead of recording as a leaf.
 * Keyed by specifier so the external map (and its positive control) still sees the edge.
 */
const CROSS_PACKAGE_SOURCE_ENTRY: Record<string, string> = {
  "@serai/core/hook": join(CORE_SRC, "hook.ts")
};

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
 * `import type { … }`. Anything else (a default binding, a namespace, a bare value name) is a
 * real runtime edge.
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

function eagerClosure(entry: string): Closure {
  const modules = new Set<string>();
  const external = new Map<string, string[]>();
  const unresolved: StaticEdge[] = [];
  const arrivedVia = new Map<string, string>();
  const queue = [entry];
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
      // Followed as source: core's own relative `.js` edges resolve exactly like the CLI's.
      const crossPackage = CROSS_PACKAGE_SOURCE_ENTRY[edge.specifier];
      if (crossPackage) {
        if (existsSync(crossPackage)) {
          if (!modules.has(crossPackage) && !arrivedVia.has(crossPackage)) arrivedVia.set(crossPackage, file);
          queue.push(crossPackage);
        } else unresolved.push(edge);
      }
    }
  }
  return { modules, external, unresolved, arrivedVia };
}

/**
 * Render one importer chain from the slim entry to `file`, so a ratchet failure names the hop that
 * has to become lazy instead of only the destination. Bounded: a cycle in the recorded parents
 * would otherwise spin, and no honest chain in this graph is anywhere near that long.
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
  return parts.join("\n     -> ");
}

/** packages/core source modules on the eager closure (the number the ceiling below pins). */
function allCoreModulesOf(closure: Closure): string[] {
  return [...closure.modules].filter((file) => file.startsWith(CORE_SRC + sep)).sort();
}

/** Subtract only the separately pinned context delta from historical attribution. */
function coreModulesBeforeContextDelivery(closure: Closure): string[] {
  return allCoreModulesOf(closure).filter(source => !CORE_CONTEXT_DELIVERY_SOURCES.includes(source));
}

/** The core closure as it stood before the run-recovery module, for the 264 to 265 step's exact arithmetic. */
function coreModulesBeforeRunRecovery(closure: Closure): string[] {
  return coreModulesBeforeQuestionPacks(closure).filter((source) => source !== CORE_RUN_RECOVERY_SOURCE);
}

/** The core closure as it stood before the C5 question-pack modules, for the 265 to 266 step's exact arithmetic. */
function coreModulesBeforeQuestionPacks(closure: Closure): string[] {
  return coreModulesBeforePromptBudgets(closure).filter((source) => !CORE_QUESTION_PACK_SOURCES.includes(source));
}

/** The core closure as it stood before the prompt-token-budget leaf, for the earlier steps' exact arithmetic. */
function coreModulesBeforePromptBudgets(closure: Closure): string[] {
  return coreModulesBeforeSqliteAuthority(closure).filter((source) => source !== CORE_PROMPT_TOKEN_BUDGETS_SOURCE);
}

/** Preserve historic step arithmetic while accounting for the separately measured SQLite leaves. */
function coreModulesBeforeSqliteAuthority(closure: Closure): string[] {
  return coreModulesBeforeSchemaCompatibility(closure).filter(source => !CORE_SQLITE_AUTHORITY_SOURCES.includes(source));
}

/** Preserve prior arithmetic while accounting for the separately measured compatibility leaf. */
function coreModulesBeforeSchemaCompatibility(closure: Closure): string[] {
  return coreModulesBeforeLeaseClaim(closure).filter(source => source !== CORE_SCHEMA_COMPATIBILITY_SOURCE);
}

/** Preserve prior arithmetic while accounting for the separately measured lease-claim leaf. */
function coreModulesBeforeLeaseClaim(closure: Closure): string[] {
  return coreModulesBeforeContextDelivery(closure).filter(source => source !== CORE_WORKFLOW_LEASE_CLAIM_SOURCE);
}

/** The core closure as it stood before the task-dependency leaf, for the earlier steps' exact arithmetic. */
function coreModulesOf(closure: Closure): string[] {
  return coreModulesBeforeRunRecovery(closure).filter((source) => source !== CORE_TASK_DEPENDENCIES_SOURCE);
}

/** The core closure as it stood before the A-RET-1 split, for the earlier steps' exact arithmetic. */
function coreModulesBeforeRetrievalSplit(closure: Closure): string[] {
  return coreModulesOf(closure).filter((source) => !CORE_RETRIEVAL_SPLIT_SOURCES.includes(source));
}

/** The core closure as it stood before the A-STORE-4 split, for the earlier steps' exact arithmetic. */
function coreModulesBeforeMirrorSplit(closure: Closure): string[] {
  return coreModulesBeforeRetrievalSplit(closure).filter((source) => !CORE_MIRROR_SPLIT_SOURCES.includes(source));
}

describe("slim hook entrypoint static import graph", () => {
  const closure = eagerClosure(ENTRY);

  it("keeps public operation schema construction off the eager hook graph", () => {
    expect(closure.modules.has(join(CORE_SRC, "operations.ts"))).toBe(true);
    expect(closure.modules.has(join(CORE_SRC, "public-operation-contracts.ts"))).toBe(false);
    expect(closure.external.has("zod")).toBe(false);
  });

  it("walks a real graph (guards the assertions below against a silently empty walk)", () => {
    expect(existsSync(ENTRY)).toBe(true);
    expect(closure.unresolved).toEqual([]);
    // The slim graph is small but never trivial; a walker that stopped at the entry would
    // make every exclusion below pass vacuously.
    expect(closure.modules.size).toBeGreaterThan(10);
    // Positive control: the narrow hook subpath IS reached, so external edges are collected.
    expect([...closure.external.keys()]).toContain("@serai/core/hook");
  });

  it("actually crosses into @serai/core's source (the barrel exclusion is not package-local)", () => {
    // Without these, "never reaches the barrel" would only mean "no apps/cli module NAMES it".
    expect(closure.modules.has(join(CORE_SRC, "hook.ts"))).toBe(true);
    // A module deep inside the subpath's closure, so the walk is following core's own
    // relative edges rather than stopping at its entry file.
    expect(closure.modules.has(join(CORE_SRC, "store", "mirror.ts"))).toBe(true);
  });

  it("keeps the receipt compatibility facade off the eager hook graph", () => {
    expect(closure.modules.has(join(CORE_SRC, "store", "sqlite-import-base.ts"))).toBe(true);
    expect(closure.modules.has(join(CORE_SRC, "store", "import-receipt-compatibility.ts"))).toBe(false);
  });

  it("keeps tuning snapshot hashing off the receipt and secret-redaction cycle", () => {
    const tuningClosure = eagerClosure(CORE_TUNING_VALIDATE_SOURCE);
    expect(tuningClosure.unresolved).toEqual([]);
    expect(tuningClosure.modules.has(CORE_HASH_LEAF_SOURCE)).toBe(true);
    expect(
      [CORE_RECEIPT_SOURCE, CORE_DIAGNOSTICS_REDACTION_SOURCE, CORE_SECRET_PATTERNS_SOURCE]
        .filter((file) => tuningClosure.modules.has(file))
        .map((file) => relative(repoRoot, file))
    ).toEqual([]);
  });

  it("never statically reaches the @serai/core barrel", () => {
    const importers = closure.external.get(CORE_BARREL) ?? [];
    expect(
      importers,
      `The slim hook graph must not statically import the ${CORE_BARREL} barrel. ` +
        "Import the symbol from \"@serai/core/hook\" (adding the export there if needed), " +
        "or make the call site an `await import()`."
    ).toEqual([]);
  });

  it("never reaches the barrel's own module from inside the hook subpath either", () => {
    // The other side of the boundary: one `export * from "./index.js"` (or any edge into a
    // module that has one) in packages/core/src/hook.ts re-attaches the entire barrel graph
    // to every hook fire, and no apps/cli-local assertion would notice.
    expect(
      closure.modules.has(CORE_BARREL_SOURCE),
      `${relative(repoRoot, CORE_BARREL_SOURCE)} must stay off the slim hook graph: ` +
        "@serai/core/hook exists to keep the barrel out of a PreToolUse process, so an " +
        "export added there must come from the specific module that owns the symbol."
    ).toBe(false);
  });

  it("keeps the connect/wire/onboard subsystem off the eager graph", () => {
    const forbidden = [
      "src/offered-repos.ts",
      "src/connect-config.ts",
      "src/wire.ts",
      "src/onboard.ts",
      "src/doctor-probe.ts",
      "src/hermes-host-capabilities.ts",
      "src/host-command-runtime.ts"
    ];
    const eager = new Set([...closure.modules].map((file) => relative(cliRoot, file)));
    expect(forbidden.filter((path) => eager.has(path))).toEqual([]);
  });

  it("never statically reaches the Supabase client library", () => {
    // A hook decides from the project-local mirror snapshot (or JSONL / in-memory); only the rare
    // `hook-start` seed touches the durable runtime, and it loads it through `await import()`.
    // Linking @supabase/supabase-js eagerly makes every governed tool call pay for a Postgres
    // client it will never open.
    const importers = [...new Set(closure.external.get(SUPABASE_CLIENT) ?? [])];
    expect(
      importers,
      `${SUPABASE_CLIENT} must stay off the slim hook graph; reached from: ${importers.join(", ")}`
    ).toEqual([]);
  });

  it("never statically reaches packages/core/src/supabase/**", () => {
    // The other half of the same guarantee. Every one of these modules was on the graph for a PURE
    // helper that merely lived there (a sha256→UUID fold, an env-int window read, a transient-error
    // predicate, an embedding-provider factory); each now lives in a neutral module that the
    // Supabase side re-exports. A new edge here means a hot path took the shortcut again.
    const reached = [...closure.modules].filter((file) => file.startsWith(CORE_SUPABASE_DIR)).sort();
    expect(
      reached.map((file) => relative(repoRoot, file)),
      "The Supabase runtime backend must stay off the slim hook graph. Chains:\n  " +
        reached.map((file) => chainTo(closure, file)).join("\n  ")
    ).toEqual([]);
  });

  it("never statically reaches the MCP client SDK", () => {
    // A hook resolves a governed DECISION; it never speaks MCP. The SDK arrived through
    // store/in-memory -> acp -> tool-router, i.e. because the in-memory store exposes an ACP tool
    // invocation method — a call the hook path cannot make.
    const reached = [...closure.external.keys()].filter((specifier) => specifier.startsWith(MCP_SDK_PREFIX)).sort();
    expect(
      reached,
      "The MCP SDK must stay off the slim hook graph; reached specifiers: " +
        reached.map((specifier) => `${specifier} <- ${[...new Set(closure.external.get(specifier) ?? [])].join(", ")}`).join(" | ")
    ).toEqual([]);
  });

  it("links no third-party package outside the allowlist", () => {
    const unexpected = [...closure.external.keys()]
      .filter((specifier) => !ALLOWED_EXTERNAL_SPECIFIERS.has(specifier))
      .sort();
    expect(
      unexpected.map((specifier) => `${specifier} <- ${[...new Set(closure.external.get(specifier) ?? [])].join(", ")}`),
      "New third-party dependency on the slim hook graph. A hook process pays this package's " +
        "resolve+parse+link on EVERY governed tool call: make the call site an `await import()`, or " +
        "add the specifier to ALLOWED_EXTERNAL_SPECIFIERS with the reason a hook decision needs it."
    ).toEqual([]);
  });

  it("keeps the eager packages/core closure at or below the measured ceiling", () => {
    const core = allCoreModulesOf(closure);
    // Guards the ceiling against a vacuous pass: a walker that never crossed into core would
    // report zero and "stay under" forever.
    expect(core.length).toBeGreaterThan(0);
    expect(
      core.length,
      `The slim hook entry now links ${core.length} packages/core modules eagerly, above the ` +
        `${CORE_MODULE_CEILING} this ratchet pins. Make the new edge \`await import()\`, or raise ` +
        "CORE_MODULE_CEILING in the same commit with the reason the hot path genuinely needs them."
    ).toBeLessThanOrEqual(CORE_MODULE_CEILING);
  });

  it("attributes the 273 to 277 step only to context delivery, continuation, read requirements and measurement", () => {
    const core = allCoreModulesOf(closure);
    const before = coreModulesBeforeContextDelivery(closure);
    expect(before).toHaveLength(273);
    expect(core).toHaveLength(277);
    expect(core.filter(source => !before.includes(source))).toEqual([...CORE_CONTEXT_DELIVERY_SOURCES].sort());
    for (const source of CORE_CONTEXT_DELIVERY_SOURCES) {
      const leaf = eagerClosure(source);
      expect(leaf.unresolved).toEqual([]);
      expect(allCoreModulesOf(leaf).filter(module => !core.includes(module))).toEqual([]);
      expect([...leaf.external.keys()].filter(specifier => !ALLOWED_EXTERNAL_SPECIFIERS.has(specifier))).toEqual([]);
    }
  });

  it("attributes the 269 to 271 step to repository authority and imported genesis only", () => {
    const core = coreModulesBeforeSchemaCompatibility(closure);
    const before = coreModulesBeforeSqliteAuthority(closure);
    expect(before).toHaveLength(269);
    expect(core).toHaveLength(271);
    expect(core.filter(source => !before.includes(source))).toEqual([...CORE_SQLITE_AUTHORITY_SOURCES].sort());
    for (const source of CORE_SQLITE_AUTHORITY_SOURCES) {
      const leaf = eagerClosure(source);
      expect(leaf.unresolved).toEqual([]);
      expect(coreModulesBeforeSchemaCompatibility(leaf).filter(module => module !== source && !before.includes(module))).toEqual([]);
    }
  });

  it("attributes the 272 to 273 step solely to the pure workflow lease-claim classifier", () => {
    const core = coreModulesBeforeContextDelivery(closure);
    const before = coreModulesBeforeLeaseClaim(closure);
    expect(before).toHaveLength(272);
    expect(core).toHaveLength(273);
    expect(core.filter(source => !before.includes(source))).toEqual([CORE_WORKFLOW_LEASE_CLAIM_SOURCE]);
    const leaf = eagerClosure(CORE_WORKFLOW_LEASE_CLAIM_SOURCE);
    expect(leaf.unresolved).toEqual([]);
    expect([...leaf.external.keys()]).toEqual([]);
    expect(coreModulesBeforeContextDelivery(leaf).filter(module => module !== CORE_WORKFLOW_LEASE_CLAIM_SOURCE && !before.includes(module))).toEqual([]);
    expect(coreModulesBeforeContextDelivery(leaf)).not.toContain(join(CORE_SRC, "workflow-lease.ts"));
  });

  it("attributes the 271 to 272 step solely to synchronous local compatibility validation", () => {
    const core = coreModulesBeforeLeaseClaim(closure);
    const before = coreModulesBeforeSchemaCompatibility(closure);
    expect(before).toHaveLength(271);
    expect(core).toHaveLength(272);
    expect(core.filter(source => !before.includes(source))).toEqual([CORE_SCHEMA_COMPATIBILITY_SOURCE]);
    const leaf = eagerClosure(CORE_SCHEMA_COMPATIBILITY_SOURCE);
    expect(leaf.unresolved).toEqual([]);
    expect([...leaf.modules]).toEqual([CORE_SCHEMA_COMPATIBILITY_SOURCE]);
    expect([...leaf.external.keys()]).toEqual([]);
  });

  it("attributes the exact-emission and bounded-observation delta", () => {
    // Later, separately attributed steps (below) are set aside so this step's arithmetic stays exact.
    const core = coreModulesBeforeMirrorSplit(closure).filter((source) => source !== CORE_EXTENSIONS_SHARED_SOURCE && source !== CORE_AGENT_SURFACES_SOURCE).filter((source) => !CORE_MEM0_SPLIT_SOURCES.includes(source) && !CORE_FLEET_LANES_SPLIT_SOURCES.includes(source)).filter((source) =>
      source !== CORE_SESSION_CLOSEOUT_OVERLAY_SOURCE &&
      source !== CORE_HARNESS_HOOK_OUTPUT_SOURCE &&
      source !== CORE_HARNESS_HUB_OUTAGE_SOURCE &&
      source !== CORE_AGENT_TEMPLATE_MANIFEST_SOURCE &&
      source !== CORE_DELEGATION_MESSAGES_INTERNAL_SOURCE
    );
    const coreSet = new Set(core);
    for (const source of CORE_EMISSION_DELTA_SOURCES) {
      expect(coreSet.has(source), `missing exact-emission graph edge: ${relative(repoRoot, source)}`).toBe(true);
    }
    expect(coreSet.has(CORE_OBSERVATION_ADMISSION_SOURCE)).toBe(true);
    const deltaSet = new Set<string>([...CORE_EMISSION_DELTA_SOURCES, CORE_OBSERVATION_ADMISSION_SOURCE]);
    const preFeatureManifest = core.filter((source) => !deltaSet.has(source));
    expect(preFeatureManifest).toHaveLength(241);
    expect(core).toHaveLength(246);
  });

  it("keeps the scheduler, its executors, and lifecycle implementation off the slim hook graph", () => {
    const core = new Set(coreModulesOf(closure).filter((source) => source !== CORE_EXTENSIONS_SHARED_SOURCE && source !== CORE_AGENT_SURFACES_SOURCE));
    expect(core).toContain(CORE_SCHEDULER_ADAPTER_SOURCE);
    for (const source of [CORE_SCHEDULER_SOURCE, join(CORE_SRC, "scheduler-runners.ts"), join(CORE_SRC, "janitor.ts")]) {
      expect(core.has(source), `unexpected schedule execution edge: ${chainTo(closure, source)}`).toBe(false);
    }
    expect([...core].filter((source) => source.startsWith(join(CORE_SRC, "data-lifecycle") + "/"))).toEqual([]);
  });

  it("keeps the bench-span retention valve a dependency-free leaf", () => {
    const source = join(CORE_SRC, "data-lifecycle", "bench-span-retention.ts");
    const valveClosure = eagerClosure(source);
    expect(valveClosure.unresolved).toEqual([]);
    expect([...valveClosure.modules].map((file) => relative(repoRoot, file))).toEqual([relative(repoRoot, source)]);
    expect([...valveClosure.external.keys()]).toEqual([]);
  });

  it("attributes the session closeout overlay, a leaf that links nothing else", () => {
    const core = coreModulesBeforeMirrorSplit(closure).filter((source) => source !== CORE_EXTENSIONS_SHARED_SOURCE && source !== CORE_AGENT_SURFACES_SOURCE).filter((source) => !CORE_MEM0_SPLIT_SOURCES.includes(source) && !CORE_FLEET_LANES_SPLIT_SOURCES.includes(source)).filter((source) =>
      source !== CORE_HARNESS_HOOK_OUTPUT_SOURCE && source !== CORE_HARNESS_HUB_OUTAGE_SOURCE &&
      source !== CORE_AGENT_TEMPLATE_MANIFEST_SOURCE &&
      source !== CORE_DELEGATION_MESSAGES_INTERNAL_SOURCE
    );
    expect(core).toContain(CORE_SESSION_CLOSEOUT_OVERLAY_SOURCE);
    // A leaf: its imports are type-only, so its own eager closure is itself. A runtime import added
    // to it later would ride onto every hook fire through the mirror, and fails here.
    const overlayClosure = eagerClosure(CORE_SESSION_CLOSEOUT_OVERLAY_SOURCE);
    expect(overlayClosure.unresolved).toEqual([]);
    expect([...overlayClosure.modules].map((file) => relative(repoRoot, file))).toEqual([relative(repoRoot, CORE_SESSION_CLOSEOUT_OVERLAY_SOURCE)]);
    expect([...overlayClosure.external.keys()]).toEqual([]);
    expect(core.filter((source) => source !== CORE_SESSION_CLOSEOUT_OVERLAY_SOURCE)).toHaveLength(246);
    expect(core).toHaveLength(247);
  });

  it("attributes the 247 to 249 step to the pure harness concern split", () => {
    const core = coreModulesBeforeMirrorSplit(closure).filter((source) => source !== CORE_EXTENSIONS_SHARED_SOURCE && source !== CORE_AGENT_SURFACES_SOURCE).filter((source) => !CORE_MEM0_SPLIT_SOURCES.includes(source) && !CORE_FLEET_LANES_SPLIT_SOURCES.includes(source)).filter((source) => source !== CORE_AGENT_TEMPLATE_MANIFEST_SOURCE &&
      source !== CORE_DELEGATION_MESSAGES_INTERNAL_SOURCE);
    expect(core).toContain(CORE_HARNESS_HOOK_OUTPUT_SOURCE);
    expect(core).toContain(CORE_HARNESS_HUB_OUTAGE_SOURCE);
    expect(core.filter((source) =>
      source !== CORE_HARNESS_HOOK_OUTPUT_SOURCE && source !== CORE_HARNESS_HUB_OUTAGE_SOURCE
    )).toHaveLength(247);
    expect(core).toHaveLength(249);
    // Leaves in the runtime sense: each may `import type` the decision shape back, but a runtime
    // edge into harness-enforcement.ts would be an ESM cycle on every hook fire.
    for (const leaf of [CORE_HARNESS_HOOK_OUTPUT_SOURCE, CORE_HARNESS_HUB_OUTAGE_SOURCE]) {
      const leafClosure = eagerClosure(leaf);
      expect(leafClosure.unresolved).toEqual([]);
      expect(
        leafClosure.modules.has(CORE_HARNESS_ENFORCEMENT_SOURCE),
        `${relative(repoRoot, leaf)} must not runtime-import harness-enforcement.ts:\n     ${chainTo(leafClosure, CORE_HARNESS_ENFORCEMENT_SOURCE)}`
      ).toBe(false);
    }
  });

  it("attributes the 249 to 250 step to the extracted agent-template manifest contract", () => {
    const core = coreModulesBeforeMirrorSplit(closure).filter((source) => source !== CORE_EXTENSIONS_SHARED_SOURCE && source !== CORE_AGENT_SURFACES_SOURCE).filter((source) => !CORE_MEM0_SPLIT_SOURCES.includes(source) && !CORE_FLEET_LANES_SPLIT_SOURCES.includes(source)).filter((source) => source !== CORE_DELEGATION_MESSAGES_INTERNAL_SOURCE);
    expect(core).toContain(CORE_AGENT_TEMPLATE_MANIFEST_SOURCE);
    expect(core.filter((source) => source !== CORE_AGENT_TEMPLATE_MANIFEST_SOURCE)).toHaveLength(249);
    expect(core).toHaveLength(250);
  });

  it("attributes the 250 to 251 step to shared delegation predicates while keeping watch cold", () => {
    const core = coreModulesBeforeMirrorSplit(closure).filter((source) => source !== CORE_EXTENSIONS_SHARED_SOURCE && source !== CORE_AGENT_SURFACES_SOURCE).filter((source) => !CORE_MEM0_SPLIT_SOURCES.includes(source) && !CORE_FLEET_LANES_SPLIT_SOURCES.includes(source));
    expect(core).toContain(CORE_DELEGATION_MESSAGES_INTERNAL_SOURCE);
    expect(core).not.toContain(CORE_DELEGATION_WATCH_SOURCE);
    const internalClosure = eagerClosure(CORE_DELEGATION_MESSAGES_INTERNAL_SOURCE);
    expect(internalClosure.unresolved).toEqual([]);
    expect([...internalClosure.modules].map((file) => relative(repoRoot, file))).toEqual([
      relative(repoRoot, CORE_DELEGATION_MESSAGES_INTERNAL_SOURCE)
    ]);
    expect([...internalClosure.external.keys()]).toEqual([]);
    expect(core.filter((source) => source !== CORE_DELEGATION_MESSAGES_INTERNAL_SOURCE)).toHaveLength(250);
    expect(core).toHaveLength(251);
  });

  it("attributes the 251 to 255 step solely to the four modules behind the mem0 barrel", () => {
    const core = coreModulesBeforeMirrorSplit(closure).filter((source) => source !== CORE_EXTENSIONS_SHARED_SOURCE && source !== CORE_AGENT_SURFACES_SOURCE).filter((source) => !CORE_FLEET_LANES_SPLIT_SOURCES.includes(source));
    for (const source of CORE_MEM0_SPLIT_SOURCES) {
      expect(core, `missing mem0 split module: ${relative(repoRoot, source)}`).toContain(source);
    }
    expect(core.filter((source) => !CORE_MEM0_SPLIT_SOURCES.includes(source))).toHaveLength(251);
    expect(core).toHaveLength(255);
  });

  it("attributes the 255 to 257 step solely to the two leaves behind the fleet-lanes barrel", () => {
    const core = coreModulesBeforeMirrorSplit(closure).filter((source) => source !== CORE_EXTENSIONS_SHARED_SOURCE && source !== CORE_AGENT_SURFACES_SOURCE);
    for (const source of CORE_FLEET_LANES_SPLIT_SOURCES) {
      expect(core, `missing fleet-lanes split module: ${relative(repoRoot, source)}`).toContain(source);
    }
    expect(core.filter((source) => !CORE_FLEET_LANES_SPLIT_SOURCES.includes(source))).toHaveLength(255);
    expect(core).toHaveLength(257);
    // Leaves in the runtime sense: each may `import type` the metadata shapes back, but a runtime edge
    // into fleet-lanes.ts would make the barrel and its own leaf an ESM cycle on every hook fire.
    const [claimsSource, completionSource] = CORE_FLEET_LANES_SPLIT_SOURCES as [string, string];
    const claimsClosure = eagerClosure(claimsSource);
    expect(claimsClosure.unresolved).toEqual([]);
    expect([...claimsClosure.modules].map((file) => relative(repoRoot, file))).toEqual([relative(repoRoot, claimsSource)]);
    expect([...claimsClosure.external.keys()]).toEqual([]);
    const completionClosure = eagerClosure(completionSource);
    expect(completionClosure.unresolved).toEqual([]);
    expect([...completionClosure.modules].map((file) => relative(repoRoot, file)).sort()).toEqual(
      [relative(repoRoot, claimsSource), relative(repoRoot, completionSource)].sort()
    );
    expect([...completionClosure.external.keys()]).toEqual([]);
  });

  it("attributes the 257 to 260 step solely to the store/mirror.ts split, with no runtime edge back", () => {
    const core = coreModulesBeforeRetrievalSplit(closure).filter((source) => source !== CORE_EXTENSIONS_SHARED_SOURCE && source !== CORE_AGENT_SURFACES_SOURCE);
    for (const source of CORE_MIRROR_SPLIT_SOURCES) {
      expect(core, `missing mirror split module: ${relative(repoRoot, source)}`).toContain(source);
      // The split-out modules may only `import type` from mirror.ts: a runtime edge back would be an
      // ESM cycle on every hook fire.
      const splitClosure = eagerClosure(source);
      expect(splitClosure.unresolved).toEqual([]);
      expect(
        splitClosure.modules.has(CORE_MIRROR_SOURCE),
        `${relative(repoRoot, source)} must not runtime-import store/mirror.ts:\n     ${chainTo(splitClosure, CORE_MIRROR_SOURCE)}`
      ).toBe(false);
      expect([...splitClosure.external.keys()]).toEqual([]);
    }
    expect(core.filter((source) => !CORE_MIRROR_SPLIT_SOURCES.includes(source))).toHaveLength(257);
    expect(core).toHaveLength(260);
  });

  it("attributes the 260 to 262 step solely to the retrieval/engine.ts split, with no runtime edge back", () => {
    const core = coreModulesOf(closure).filter((source) => source !== CORE_EXTENSIONS_SHARED_SOURCE && source !== CORE_AGENT_SURFACES_SOURCE);
    // The engine was already on the hot path; the split must not be what put it there.
    expect(core).toContain(CORE_RETRIEVAL_ENGINE_SOURCE);
    for (const source of CORE_RETRIEVAL_SPLIT_SOURCES) {
      expect(core, `missing retrieval split module: ${relative(repoRoot, source)}`).toContain(source);
      // The leaves may only `import type` the ranked row shape from engine.ts: a direct runtime
      // edge back would make the engine and its own leaf an ESM cycle. (The transitive closure does
      // reach engine.ts through records.ts — the core graph's pre-existing engine -> records -> ... ->
      // retrieval/index -> engine loop — so the guard is on the leaf's OWN edges, not its closure.)
      const directTargets = staticEdges(readFileSync(source, "utf8"), source)
        .filter((edge) => edge.specifier.startsWith("."))
        .map((edge) => resolveRelative(source, edge.specifier));
      expect(directTargets).not.toContain(undefined);
      expect(
        directTargets,
        `${relative(repoRoot, source)} must not runtime-import retrieval/engine.ts`
      ).not.toContain(CORE_RETRIEVAL_ENGINE_SOURCE);
      expect(readFileSync(source, "utf8")).toMatch(/import type \{ RankedRecord \} from "\.\/engine\.js";/);
      const splitClosure = eagerClosure(source);
      expect(splitClosure.unresolved).toEqual([]);
      // Every module a leaf links was already on the eager closure before the split.
      expect([...splitClosure.modules].filter((file) => file !== CORE_AGENT_SURFACES_SOURCE && file !== CORE_TASK_DEPENDENCIES_SOURCE && file !== CORE_RUN_RECOVERY_SOURCE && file !== CORE_PROMPT_TOKEN_BUDGETS_SOURCE && file !== CORE_WORKFLOW_LEASE_CLAIM_SOURCE && !CORE_QUESTION_PACK_SOURCES.includes(file) && !CORE_CONTEXT_DELIVERY_SOURCES.includes(file) && !core.includes(file)).map((file) => relative(repoRoot, file))).toEqual([]);
      expect([...splitClosure.external.keys()].filter((specifier) => !ALLOWED_EXTERNAL_SPECIFIERS.has(specifier))).toEqual([]);
    }
    expect(core.filter((source) => !CORE_RETRIEVAL_SPLIT_SOURCES.includes(source))).toHaveLength(260);
    expect(core).toHaveLength(262);
  });

  it("attributes the 262 to 263 step to the extensions shared leaf and keeps the MCP half off the graph", () => {
    const core = coreModulesOf(closure).filter((source) => source !== CORE_AGENT_SURFACES_SOURCE);
    expect(core).toContain(CORE_EXTENSIONS_SHARED_SOURCE);
    expect(core.filter((source) => source !== CORE_EXTENSIONS_SHARED_SOURCE)).toHaveLength(262);
    expect(core).toHaveLength(263);
    // A leaf: type-only imports, so its own eager closure is itself and links no package.
    const sharedClosure = eagerClosure(CORE_EXTENSIONS_SHARED_SOURCE);
    expect(sharedClosure.unresolved).toEqual([]);
    expect([...sharedClosure.modules].map((file) => relative(repoRoot, file))).toEqual([relative(repoRoot, CORE_EXTENSIONS_SHARED_SOURCE)]);
    expect([...sharedClosure.external.keys()]).toEqual([]);
    // The MCP-connection half (extensions/mcp-*.ts) is reached by no hook path.
    const mcpHalf = core.filter((source) => source.startsWith(CORE_EXTENSIONS_DIR) && source !== CORE_EXTENSIONS_SHARED_SOURCE);
    expect(
      mcpHalf.map((source) => relative(repoRoot, source)),
      "The extensions MCP half must stay off the slim hook graph. Chains:\n  " +
        mcpHalf.map((source) => chainTo(closure, source)).join("\n  ")
    ).toEqual([]);
  });

  it("attributes the 263 to 264 step to the dependency-free agent surface registry", () => {
    const core = coreModulesOf(closure);
    expect(core).toContain(CORE_AGENT_SURFACES_SOURCE);
    expect(core.filter((source) => source !== CORE_AGENT_SURFACES_SOURCE)).toHaveLength(263);
    expect(core).toHaveLength(264);
    const registryClosure = eagerClosure(CORE_AGENT_SURFACES_SOURCE);
    expect(registryClosure.unresolved).toEqual([]);
    expect([...registryClosure.modules].map((file) => relative(repoRoot, file))).toEqual([
      relative(repoRoot, CORE_AGENT_SURFACES_SOURCE)
    ]);
    expect([...registryClosure.external.keys()]).toEqual([]);
  });

  it("attributes the 264 to 265 step to the dependency-free task-dependency validator", () => {
    const core = coreModulesBeforeRunRecovery(closure);
    expect(core).toContain(CORE_TASK_DEPENDENCIES_SOURCE);
    expect(core.filter((source) => source !== CORE_TASK_DEPENDENCIES_SOURCE)).toHaveLength(264);
    expect(core).toHaveLength(265);
    const validatorClosure = eagerClosure(CORE_TASK_DEPENDENCIES_SOURCE);
    expect(validatorClosure.unresolved).toEqual([]);
    expect([...validatorClosure.modules].map((file) => relative(repoRoot, file))).toEqual([
      relative(repoRoot, CORE_TASK_DEPENDENCIES_SOURCE)
    ]);
    expect([...validatorClosure.external.keys()]).toEqual([]);
  });

  it("attributes the 265 to 266 step to run-recovery, which links only modules already on the graph", () => {
    const core = coreModulesBeforeQuestionPacks(closure);
    expect(core).toContain(CORE_RUN_RECOVERY_SOURCE);
    const before = core.filter((source) => source !== CORE_RUN_RECOVERY_SOURCE);
    expect(before).toHaveLength(265);
    expect(core).toHaveLength(266);
    const recoveryClosure = eagerClosure(CORE_RUN_RECOVERY_SOURCE);
    expect(recoveryClosure.unresolved).toEqual([]);
    expect(
      [...recoveryClosure.modules].filter((file) => file !== CORE_RUN_RECOVERY_SOURCE && !before.includes(file)).map((file) => relative(repoRoot, file))
    ).toEqual([]);
    expect([...recoveryClosure.external.keys()].filter((specifier) => !ALLOWED_EXTERNAL_SPECIFIERS.has(specifier))).toEqual([]);
  });

  it("attributes the 266 to 268 step to the two question-pack modules, which link only modules already on the graph", () => {
    const core = coreModulesBeforePromptBudgets(closure);
    for (const source of CORE_QUESTION_PACK_SOURCES) expect(core).toContain(source);
    const before = core.filter((source) => !CORE_QUESTION_PACK_SOURCES.includes(source));
    expect(before).toHaveLength(266);
    expect(core).toHaveLength(268);
    for (const source of CORE_QUESTION_PACK_SOURCES) {
      const packClosure = eagerClosure(source);
      expect(packClosure.unresolved).toEqual([]);
      expect(
        [...packClosure.modules]
          .filter((file) => !CORE_QUESTION_PACK_SOURCES.includes(file) && !before.includes(file))
          .map((file) => relative(repoRoot, file))
      ).toEqual([]);
      expect([...packClosure.external.keys()].filter((specifier) => !ALLOWED_EXTERNAL_SPECIFIERS.has(specifier))).toEqual([]);
    }
  });

  it("attributes the 268 to 269 step to the prompt-token-budget leaf, which links nothing", () => {
    const core = coreModulesBeforeSqliteAuthority(closure);
    expect(core).toContain(CORE_PROMPT_TOKEN_BUDGETS_SOURCE);
    expect(core.filter((source) => source !== CORE_PROMPT_TOKEN_BUDGETS_SOURCE)).toHaveLength(268);
    expect(core).toHaveLength(269);
    const leafClosure = eagerClosure(CORE_PROMPT_TOKEN_BUDGETS_SOURCE);
    expect(leafClosure.unresolved).toEqual([]);
    expect([...leafClosure.modules].map((file) => relative(repoRoot, file))).toEqual([
      relative(repoRoot, CORE_PROMPT_TOKEN_BUDGETS_SOURCE)
    ]);
    expect([...leafClosure.external.keys()]).toEqual([]);
  });

  it("keeps the full CLI command graph off the eager graph", () => {
    const eager = new Set([...closure.modules].map((file) => relative(cliRoot, file)));
    for (const path of ["src/index.ts", "src/runtime-store.ts", "src/sync-daemon.ts"]) {
      expect(eager.has(path), `${path} must stay off the slim hook graph`).toBe(false);
    }
    // @serai/bench is the measurement harness; a hook decision never touches it.
    expect([...closure.external.keys()]).not.toContain("@serai/bench");
  });
});

/**
 * C-OPT-prompt-hook-import-scan. The installed-skill probe runs on every UserPromptSubmit (and
 * SessionStart / PostCompact / SubagentStart) fire, so it is LAZY — a PreToolUse process never
 * links it — but it is not "anything goes" lazy: it used to load `import-scan.js` through a
 * computed specifier, which esbuild cannot inline, so every prompt resolved, parsed and linked the
 * whole `@serai/core` barrel plus the onboard installer beside the bundle's own core copy
 * (184 ms p50 of a 343 ms prompt hook). The static ratchet above cannot see that cost, because a
 * dynamic import is not a static edge. These cases pin the probe's own closure instead: a literal
 * specifier (both bundles inline it), no barrel, no installer, and not one packages/core module the
 * slim hook does not already link — so the ceiling stays put and the win cannot silently rot.
 */
describe("per-prompt installed-skill probe", () => {
  const PROBE = join(cliRoot, "src", "installed-skill-paths.ts");
  const HOOK_CORE = join(cliRoot, "src", "harness-hook-core.ts");
  const hookClosure = eagerClosure(ENTRY);
  const probeClosure = eagerClosure(PROBE);

  function installedSkillsPhase(): string {
    const source = readFileSync(HOOK_CORE, "utf8");
    const start = source.indexOf("let injectionInstalledSkillRoot");
    const end = source.indexOf('markHookPhase("installed-skills")', start);
    expect(start, "installed-skills phase start marker").toBeGreaterThan(-1);
    expect(end, "installed-skills phase end marker").toBeGreaterThan(start);
    return source.slice(start, end);
  }

  it("is loaded through a literal dynamic import of the leaf, never import-scan.js", () => {
    const phase = installedSkillsPhase();
    const code = stripComments(phase);
    expect(code).toContain('await import("./installed-skill-paths.js")');
    expect(code).not.toContain("import-scan");
  });

  it("stays lazy: the slim hook never links it statically", () => {
    expect(hookClosure.modules.has(PROBE)).toBe(false);
    expect(hookClosure.modules.has(join(cliRoot, "src", "skill-roots.ts"))).toBe(false);
  });

  it("never reaches the @serai/core barrel, the installer or a package the slim hook does not allow", () => {
    expect(probeClosure.unresolved).toEqual([]);
    const external = [...probeClosure.external.keys()];
    expect(external).toContain("@serai/core/hook");
    expect(external).not.toContain(CORE_BARREL);
    // Only what the slim hook itself may link (`yaml` arrives through `@serai/core/hook`).
    expect(external.filter((specifier) => !ALLOWED_EXTERNAL_SPECIFIERS.has(specifier))).toEqual([]);
    expect(probeClosure.modules.has(CORE_BARREL_SOURCE)).toBe(false);
    const cliModules = [...probeClosure.modules]
      .filter((file) => file.startsWith(join(cliRoot, "src") + sep))
      .map((file) => relative(cliRoot, file))
      .sort();
    // Exactly the probe and the path half of onboard.ts: not import-scan.ts, onboard.ts,
    // connect-config.ts, skill-install-provenance.ts or skill-projection.ts.
    expect(cliModules).toEqual(["src/installed-skill-paths.ts", "src/skill-roots.ts"]);
  });

  it("links no packages/core module the slim hook does not already link", () => {
    const hookCore = new Set(coreModulesOf(hookClosure));
    const probeCore = coreModulesOf(probeClosure);
    // Guards the subset check against a vacuous pass: the walk must cross into core/hook.
    expect(probeCore).toContain(join(CORE_SRC, "hook.ts"));
    expect(probeCore).toContain(join(CORE_SRC, "skills-manifest.ts"));
    expect(probeCore.filter((file) => !hookCore.has(file)).map((file) => relative(repoRoot, file))).toEqual([]);
  });
});

/**
 * W-36-26. `docs/ARCHITECTURE.md` narrates this ratchet in prose, and prose that RESTATES a
 * tuned constant rots the moment the constant moves: the doc kept saying 246 while the ceiling
 * had already ratcheted to 253, so a reader (human or agent) planning hot-path work budgeted
 * against a number that had not been true for days.
 *
 * The fix is one-directional — the doc CITES `CORE_MODULE_CEILING` by name instead of paraphrasing
 * it — and this guard is what makes the citation load-bearing: the next raise fails here until the
 * narration moves with it, in the same commit that moves the constant.
 */
describe("docs/ARCHITECTURE.md hook import-graph ceiling drift", () => {
  const architecturePath = join(repoRoot, "docs", "ARCHITECTURE.md");

  function citedCeilings(): number[] {
    return [...readFileSync(architecturePath, "utf8").matchAll(/CORE_MODULE_CEILING = (\d+)/g)].map((match) =>
      Number(match[1])
    );
  }

  it("cites the ceiling constant by name in both import-graph passages", () => {
    // Guards the equality assertion below against a vacuous pass: a doc that dropped every
    // citation would satisfy "all cited values match" with an empty list forever.
    expect(
      citedCeilings().length,
      "docs/ARCHITECTURE.md must cite `CORE_MODULE_CEILING = <n>` in both import-graph passages " +
        "(the ratchet statement and the measured-win paragraph) so this guard can pin them."
    ).toBeGreaterThanOrEqual(2);
  });

  it("narrates exactly the ceiling the ratchet pins", () => {
    for (const cited of citedCeilings()) {
      expect(
        cited,
        `docs/ARCHITECTURE.md narrates a ${cited}-module hook ceiling, but hook-import-graph.test.ts ` +
          `pins CORE_MODULE_CEILING = ${CORE_MODULE_CEILING}. Raising the ratchet must update the doc ` +
          "in the SAME commit."
      ).toBe(CORE_MODULE_CEILING);
    }
  });

  it("no longer restates a bare ceiling number the constant can outrun", () => {
    // The exact shape that drifted: "...pins the reachable packages/core module count as a
    // ceiling (246)." A bare parenthesised literal is unanchored to the test that owns it.
    expect(readFileSync(architecturePath, "utf8")).not.toMatch(/as a ceiling \(\d+\)/);
  });
});
