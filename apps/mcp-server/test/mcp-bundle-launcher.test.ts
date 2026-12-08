import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildMcpBundle,
  inspectCoreDistFreshness,
  MCP_BUNDLE_ENTRY,
  MCP_BUNDLE_ENTRY_OUTPUT,
  MCP_BUNDLE_EXTERNALS,
  MCP_BUNDLE_RUNTIME_REQUIRES,
  type McpBundleManifest
} from "../scripts/build-mcp-bundle.mjs";
import { MCP_BUNDLE_TIE_SETTLE_MS, mcpLauncherSource } from "../scripts/mcp-launcher-source.mjs";

/**
 * W-36-21. The MCP path now has the hook path's three pieces: an esbuild bundle, a
 * `module.enableCompileCache()` launcher, and ratchets that keep both honest.
 *
 * The bundle is only a win if three things stay true, and all three are silent when they break:
 *
 *   - LAZY DOMAIN CHUNKS SURVIVE. Drop `splitting: true` and esbuild inlines all 29 domain modules
 *     into the entry chunk. Every tool still works, every existing test still passes, and the
 *     server quietly parses the whole tool surface on every start — undoing finding #12. The
 *     negative control below builds the same entry WITHOUT splitting and proves the assertion can
 *     distinguish the two, so a green here means something.
 *   - NATIVE/WASM STAYS RESOLVABLE. cedar-wasm, better-sqlite3 and the o200k_base encoding are
 *     `createRequire(import.meta.url)` requires inside packages/core. In the bundle that URL is the
 *     OUTPUT file, so they resolve from apps/mcp-server/node_modules. Without those direct
 *     dependencies cedar throws and every governed decision fails CLOSED — the worst kind of
 *     regression, because the server still starts and still answers tools/list.
 *   - THE PROTOCOL SURFACE IS UNCHANGED. The first `tools/list` must be byte-identical between a
 *     source run and a bundle run. Not "same tool names": same bytes, so schemas, annotations,
 *     ordering and descriptions are all covered by one assertion nobody can weaken by accident.
 */

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "..");
const SOURCE_ENTRY = join(packageRoot, "src", "index.ts");
const TSX_LOADER = join(packageRoot, "node_modules", "tsx", "dist", "loader.mjs");

/** `proxies` is catalog-hydrated and has no static module. */
let STATIC_DOMAINS: readonly string[];

/**
 * `src/tools/public-invocation.ts` is a shared helper that merely lives in the domain directory; it
 * is on the eager graph on purpose (see test/mcp-import-graph.test.ts). Naming it here keeps the
 * "no tools/ module is eager" assertion from being quietly widened to hide a real domain.
 */
const EAGER_TOOL_HELPERS = ["public-invocation"];

/**
 * Byte ratchets on the emitted bundle. Measured at the commit that introduced them:
 * eager 5,151,867 B across 8 chunks; total 5,500,540 B. The ceilings carry a small margin because
 * the eager set inlines packages/core dist, which moves for reasons that have nothing to do with
 * this artifact — but they are still a RATCHET: a raise needs a recorded reason in the same commit,
 * and a genuine reduction should lower them so the win cannot rot away.
 *
 * Raised 2026-09-28 (landing-0928 stack, integration train 3): eager 5,374,076 B at main 3fb482a65 grew to
 * 5,427,578 B at the stack tip b49cdd02e (+53,502 B spread over 16 PRs of ordinary feature code; the
 * largest single PR added +10.3 KB and no third-party module or large subsystem became eager), so the
 * eager ceiling moves 5,400,000 -> 5,433,000 (~0.1% headroom). Total 5,785,098 B stays under its ceiling.
 * Raised again 2026-09-28 (landing-0928 integration train 5): 5,429,151 B at main 2b951609e grew to
 * 5,439,963 B with #180 (+5,928 B, store keyset continuation bounds) and #181 (+4,884 B, #130's retrieval
 * repair), both ordinary feature code; the eager ceiling moves 5,433,000 -> 5,445,000 (~0.1% headroom).
 * Total 5,797,805 B stays under its ceiling.
 * Raised again 2026-09-28 (landing-0928 integration train 6): #179 (DB-L-E) adds the transport admission and
 * circuit breaker that wraps every database request, so it is legitimately eager: eager 5,439,963 B ->
 * 5,451,460 B (+11,497 B) and total 5,797,805 B -> 5,809,302 B (+11,497 B). Eager 5,445,000 -> 5,457,000 and
 * total 5,800,000 -> 5,815,000 (~0.1% headroom each).
 * Raised again 2026-10-01 (#149): the governed `git.push` native tool (its config refusals, pinned push
 * settings and porcelain confirmation) sits in the eager native-tool dispatcher with every other native
 * handler, so it is eager: eager 5,456,833 B -> 5,466,537 B (+9,704 B) and total 5,814,675 B ->
 * 5,824,379 B (+9,704 B). Eager 5,457,000 -> 5,466,700 and total 5,815,000 -> 5,824,550 (~150 B headroom).
 * Raised again 2026-10-03 (night-1002 integration train 3): the repository-bypass owner-grant verifier
 * (apps/mcp-server/src/bypass-grant.ts: physical-root binding, bounded untrusted-metadata reads, native-Git
 * identity with an overall deadline) runs during MCP repo binding at startup, so it is legitimately eager:
 * eager 5,466,537 B -> 5,472,451 B (+5,914 B) and total 5,824,379 B -> 5,830,293 B (+5,914 B). The same train's
 * sparse-cosine skill-forge aggregation (packages/core/src/skill-forge-aggregation.ts, reached through the eager
 * core entry) adds 1,706 B: eager 5,474,157 B, total 5,831,999 B. Eager 5,466,700 -> 5,474,300 and total
 * 5,824,550 -> 5,832,150 (~150 B headroom each).
 * Raised again 2026-10-03 (night-1002 integration train 4, 21 lanes): the eager core entry carries the train's
 * hardening of hook observation refusals, lane-claim overlap preflight, bypass lexical-root parity, refresh paging,
 * repair-ask sidecar stamping, lifecycle totals, authority-gate defaults and the addAgentSkill dedup-gate split:
 * eager 5,474,157 B -> 5,481,584 B (+7,427 B) and total 5,831,999 B -> 5,839,426 B (+7,427 B), all in the cold-start
 * set. Eager 5,474,300 -> 5,481,750 and total 5,832,150 -> 5,839,600 (~170 B headroom each).
 * Raised again 2026-10-03 (night-1002 integration train 5): egress host pinning, the mcp-server context-leaf split,
 * approval-lifetime checks and the gate/test infrastructure add eager 5,481,584 B -> 5,483,551 B (+1,967 B) and total
 * 5,839,426 B -> 5,841,399 B (+1,973 B). Eager 5,481,750 -> 5,483,750 and total 5,839,600 -> 5,841,600 (~200 B headroom).
 * Train 6 (2026-10-03): the MCP SDK client now loads lazily (stdin-initialization fix included), which lowers eager;
 * security work (context-source glob restrictions, sealed-payload refusal, bound git-push approval input, yolo policy
 * floors) adds code. Eager 5,483,551 B -> 5,473,397 B (-10,154 B) and total 5,841,399 B -> 5,865,161 B (+23,762 B).
 * Eager LOWERED 5,483,750 -> 5,473,600; total raised 5,841,600 -> 5,865,350 (~200 B headroom each).
 * Train 7: the delegation-watch / scheduler-runner extraction off the hook graph and the init-helper move add
 * eager 5,473,397 B -> 5,476,095 B (+2,698 B) and total 5,865,161 B -> 5,869,363 B (+4,202 B). Eager 5,473,600 ->
 * 5,476,300 and total 5,865,350 -> 5,869,550 (~200 B headroom each).
 * Train 18: the contributor fixes for fan-out group isolation, the verificationStatus vocabulary check and the
 * byte-exact provenance-stamp strip (all core code that the bundle pulls in) bring eager to 5,527,494 B (+1,814 B
 * over the train-17 ceiling) and total to 5,921,511 B. Eager 5,525,680 -> 5,527,700 and total 5,919,690 -> 5,921,710
 * (~200 B headroom each).
 * Train 19: cloud fixes for receipt metadata recovery after Supabase round trips and the maintenance-pass redaction
 * memo add core code the bundle pulls in: eager 5,527,494 B -> 5,529,463 B (+1,969 B) and total 5,921,511 B ->
 * 5,923,480 B (+1,969 B). Eager 5,527,700 -> 5,529,660 and total 5,921,710 -> 5,923,680 (~200 B headroom each).
 * Train 20: recipe dependency-graph validation (task-dependencies.ts, reached through validateRecipeManifest on the
 * MCP workflow path) adds eager 5,529,463 B -> 5,532,617 B (+3,154 B) and total 5,923,480 B -> 5,926,634 B
 * (+3,154 B). Eager 5,529,660 -> 5,532,820 and total 5,923,680 -> 5,926,840 (~200 B headroom each).
 * Train 22: Orvant harvest C6 run-recovery advice in the diagnostics bundle (diagnostics.ts is in the cold-start
 * set) adds eager 5,532,617 B -> 5,542,584 B (+9,967 B) and total 5,926,634 B -> 5,936,601 B (+9,967 B).
 * Eager 5,532,820 -> 5,542,780 and total 5,926,840 -> 5,936,800 (~200 B headroom each).
 * Train 24 (2026-10-04): the b-sec-inspect round-4 shell/credential inspectors (tool-inspectors.ts is in the cold-start
 * set), Orvant harvest C5 question packs + attention ordering, the C4 verification manifest and the project
 * workspace-binding guard add eager 5,542,584 B -> 5,577,684 B (+35,100 B) and total 5,936,601 B -> 5,972,342 B
 * (+35,741 B). Eager 5,542,780 -> 5,577,880 and total 5,936,800 -> 5,972,540 (~200 B headroom each).
 * Train 25 (2026-10-04): the contributor PR wave (share TTL and receipt-ownership checks, skill save gates on
 * hub.add_skill, provenance identity validation, Composio binding readiness, directory-fsync helpers) and the
 * fail-closed fleet verification precedence (issue #189) add eager 5,577,684 B -> 5,585,787 B (+8,103 B) and total
 * 5,972,342 B -> 5,980,641 B (+8,299 B). Eager 5,577,880 -> 5,585,990 and total 5,972,540 -> 5,980,840
 * (~200 B headroom each).
 *
 * 2026-10-07: three landing trains of reviewed fixes (contributor pull requests #705-#809 with maintainer
 * follow-ups, and the backlog work items for policy fail-closed reasons, skill-name integrity and store
 * readiness) grew the shared core the server imports: eager 5,744,989 B -> 5,762,237 B (+17,248 B) and total
 * 6,150,469 B -> 6,168,167 B (+17,698 B). No new eager module was added (the import-graph ceilings are
 * unchanged). Eager 5,757,000 -> 5,775,000 and total 6,163,000 -> 6,181,000 (~13 KB headroom each).
 *
 * 2026-10-09 (SQLite local-primary + opt-in context quality integration): measured eager
 * 5,805,900 B and total 6,214,148 B. SQLite authority and verified journal/import replay
 * belong to runtime-store initialization; scoped admission/collection parity belongs to the
 * context compiler already on the shared core graph. No new eager tools domain is allowed.
 * Ceilings move 5,786,000 -> 5,806,100 and 6,194,000 -> 6,214,348 (200 B headroom).
 *
 * 2026-10-09 (combined i5 review fixes): historical receipt-shape verification, durable
 * marking reconciliation, readable schedule targets, typed decision refusals and authoritative
 * MCP ledger counts compose the existing eager core/context graph. Rebuilt eager/total grow
 * by 3,658 B from i4 to 5,809,558 B / 6,217,806 B; lazy stays 408,248 B. No new eager tools
 * domain is admitted. Ceilings move to 5,809,758 / 6,218,006 B with the same 200 B headroom.
 *
 * 2026-10-10 (combined t3): measured eager 5,898,202 B, lazy 426,010 B,
 * total 6,324,212 B with combined core dist in the package-cwd fixture layout.
 * Reviewed schema compatibility/scoped-reader glue and synchronous imported-genesis receipt
 * verification account for the eager increase; local document/recovery and lifecycle paths
 * remain lazy. No eager tool domain or dependency allowlist is widened. Both byte ceilings
 * retain the existing 200 B measurement margin.
 *
 * 2026-10-11 (train A): the exact base and candidate rebuilt in the package-cwd
 * fixture layout measure 5,898,202 -> 5,899,220 B eager and 6,324,212 -> 6,325,230 B
 * total. Core Unicode window repair and scoped parsing/validation fixes add 1,018 B
 * to the existing shared closure. Lazy bytes remain 426,010 B; all 30 tool-domain
 * chunk mappings and external dependencies retain their boundaries. Both ceilings
 * keep the existing 200 B measurement margin; no domain or dependency ban changes.
 *
 * 2026-10-11 (train B, eleven packs): the exact base and candidate rebuilt in the package-cwd
 * fixture layout measure 5,899,220 -> 5,994,056 B eager (+94,836), 426,010 -> 425,405 B lazy
 * and 6,325,230 -> 6,419,461 B total. Measured at each pack boundary, the eager growth is
 * +26,163 B from the shared public operation contracts, current-contract discovery and public
 * failure projection (#977 #982 #984), +7,968 B from principal admission and policy
 * composition (#968 #969 #978), +423 B from the core-small review fixes and +60,334 B from
 * workflow lease recovery, fan-out lifecycle and trigger outcome trails (#980 #985 #986), all
 * in core modules the server already linked plus five modules new to the eager set
 * (tool-contract.ts, public-failure, public-operation-contracts, workflow-lease,
 * workflow-lease-claim). The 38 lazy chunks, the lazy placement of all 29 tool domains, the one
 * eager tools/ helper and the external import list are unchanged. Both ceilings keep the
 * existing 200 B measurement margin.
 *
 * 2026-10-11 (train B, final sources): the frozen source-manifest import evidence (#942) adds
 * 4,534 B eager and 5,392 B lazy on top of the figures above: 5,998,590 B eager, 430,797 B lazy,
 * 6,429,387 B total. store/sqlite-import-source-manifest joins the eager set behind the import
 * base the server already linked (+2,493 B of input; the rest is three more shared chunks), and
 * one more lazy chunk appears (39). Tool-domain laziness, the eager tools/ helper and the
 * external import list are unchanged. Same 200 B margin.
 *
 * 2026-10-13 (reviewed PR integration): independent fresh builds of 35ccfd01 and the final
 * aa5534b6 runtime measure 6,101,774 -> 6,103,457 B eager, unchanged 433,805 B lazy and
 * 6,535,579 -> 6,537,262 B total. The +1,683 B is reviewed validation/expiry/retry guards,
 * deterministic ties, tuning parity and literal evidence redaction in already-linked core
 * modules. All 29 tool domains remain lazy; 20 eager/39 lazy chunks and Node builtin externals
 * are unchanged. These ceilings retain only the existing 200 B measurement margin.
 *
 * 2026-10-15 (reviewed runtime corrections, source 49953cc30): measured 6,121,281 B eager,
 * 433,825 B lazy and 6,555,106 B total. The +17,824 B eager over the prior measured baseline
 * is in already-linked core: advisory auditing, truthful failures, bounded egress matching,
 * validation/evidence ordering and same-key uncertainty recovery. These checks participate
 * in ordinary invocation/runtime handling. Static-import tracing and actual file sizes retain
 * the same 20 eager/39 lazy chunks, all 29 lazy tool domains and external native dependencies;
 * no domain is promoted into startup. Both ceilings keep the existing 200 B margin.
 *
 * 2026-10-15 (reviewed boundary corrections, source 18bba3d2841e): measured 6,126,436 B eager,
 * unchanged 433,825 B lazy and 6,560,261 B total. The +5,155 B is validation, exact chronology,
 * revision authority and safe diagnostics within already-linked core modules. Independent
 * emitted-file sums and static-import tracing confirm the same 20 eager/39 lazy chunks,
 * all 29 lazy tool domains and the same 22 builtin externals. No MCP domain moves into
 * startup; both ceilings retain the existing 200 B measurement margin.
 *
 * 2026-10-15 (reviewed capacity, chronology and SQLite allocation corrections, source dfde0e66):
 * measured 6,129,495 B eager, unchanged 433,825 B lazy and 6,563,320 B total. The +3,059 B
 * is ordinary boundary validation, exact clock arithmetic and detached rollback-image handling
 * in already-linked core modules. Independent emitted-file sums and TypeScript-AST static import
 * tracing retain 20 eager/39 lazy chunks, all 29 lazy tool domains and 22 builtin externals.
 * Native/WASM/tokenizer dependencies retain their external resolution. Both ceilings keep the
 * existing 200 B measurement margin; no import-graph or dependency allowance is widened.
 *
 * 2026-10-15 (reviewed receipt identity and uncertainty follow-up): measured 6,129,922 B eager,
 * unchanged 433,825 B lazy and 6,563,747 B total. The +427 B is same-identity recovery guidance
 * and duplicate-dispatch exclusion in four already-linked invocation/recovery functions.
 * Independent file sums and AST import tracing retain 20 eager/39 lazy chunks, all 29 lazy tool
 * domains and the same external imports. Adapter metadata ordering adds no new import; SDK
 * explanation prose is absent from the emitted bundle. Both ceilings retain the 200 B margin.
 *
 * 2026-10-18 (train A, reviewed PRs #1375 #1428 #1444 #1460 #1466 #1472, source 607354b5e):
 * measured 6,132,362 B eager, 433,852 B lazy and 6,566,214 B total, from 6,129,987 / 433,825 /
 * 6,563,812 on 5e4d7a0c3 (core dist rebuilt per step, built from apps/mcp-server). Eager deltas:
 * usage counter preflight in retrieval/usage.ts and context/exposure.ts +1,369 (+27 lazy, from
 * the invocations tool domain), approval RPC SQLSTATE guard +97, MCP discovery failure reason
 * +237, deferred policy span rendering +128, iterative safeBody digest +441, explicit-risk permit
 * check +103. All are validation or diagnostics inside already-linked core modules; the test-only
 * and CLI-only train commits add 0 B. The same 20 eager/39 lazy chunks, all lazy tool domains
 * and 22 external imports remain, and SDK ledger prose is absent from the emitted bundle. Both
 * ceilings keep the existing 200 B margin.
 *
 * 2026-10-18 (train B, reviewed PRs #1477 #1478 #1481 #1457 #1459 #1464 #1465 #1467 #1469 #1458
 * #1468, source f2eb4d632): measured 6,136,001 B eager, unchanged 433,852 B lazy and 6,569,853 B
 * total, from 6,132,362 / 433,852 / 6,566,214 on train A 9e1694826 (core dist rebuilt per step,
 * built from apps/mcp-server). Eager deltas: janitor numeric range checks +811, unreadable tool
 * input normalization +797 (input-validation +659, public-operation-contracts +138), strict
 * scratchpad updatedSince instant +524, nonfinite compact budget guards +485, MCP tunnel
 * idempotencyKey type check +296 (http.ts), mode ttl overflow diagnostic +178, hub token clock
 * guards +173, join policy diagnostic +152, encryption AAD shape check +149, binary skill tie
 * ordering +91 and binary cold-tier tie ordering -17. All are validation or diagnostics inside
 * already-linked modules; the CLI-only, test-only and SDK ledger commits add 0 B and their raise
 * commits net to zero. No input is added or removed, the same 20 eager/39 lazy chunks, all lazy
 * tool domains and 22 external imports remain, and SDK ledger prose is absent from the emitted
 * bundle. Both ceilings keep the existing 200 B margin.
 *
 * 2026-10-18 (train C, reviewed PRs #1461 #1463 #1471 #1473 #1486, source 6a85f3aaa): measured
 * 6,137,249 B eager, 434,641 B lazy and 6,571,890 B total, from 6,136,001 / 433,852 / 6,569,853
 * on train B 8e6acd370 (core dist rebuilt per step, built from apps/mcp-server, confirmed by a
 * per-input esbuild metafile diff). Eager deltas: sampled-volume overflow guard in
 * data-lifecycle/compaction.ts +404, versioned forge watermark in skill-forge/provenance.ts +215,
 * idempotent replay fan-out group resolution in delegation.ts +304, equal-age recency tie order
 * in retrieval/scoring.ts +71, and the encryption.ts import narrowing to context/scope.js +254
 * eager / +789 lazy. That last import edge re-partitions esbuild's shared chunks (the triggers/
 * datasets/operations chunk merges into the main core chunk and the embedding/tuning chunk
 * splits in two), so eager chunks go 20 -> 21, merged modules gain deconflicted identifiers
 * (+345 B of input, -91 B of chunk overhead) and each lazy chunk carries one more 23 B
 * side-effect import of an eager chunk. No input is added or removed (771 eager, 51 lazy), no
 * lazy tool domain moves into startup, 39 lazy chunks and 22 external imports remain, and the
 * web, CLI-only, bench, test-only and SDK ledger commits add 0 B. Both ceilings keep the existing
 * 200 B margin.
 *
 * 2026-10-20 (train-1020, source 619fb7b8a): identical package-cwd builds at base 4141b64fb
 * and the candidate measure 6,137,249 -> 6,137,551 B eager (+302), 434,641 -> 434,802 B lazy
 * (+161), and 6,571,890 -> 6,572,353 B total (+463). Per-input esbuild deltas attribute eager
 * growth to delegation.ts skill audience filtering (275086f97, +185), errors.ts own-key-safe
 * provenance copying (9543e19c1, +25), and goals.ts unsupported-kind refusal (1ac7412db, +92).
 * Lazy growth is agents.ts actionable liveness errors (fd1760da5, +20 including import overhead)
 * and scoped first-page bounds (2e814549e/9226b6b8a, +141). These are validation/projection code
 * in existing modules: all 947 inputs, 21 eager/39 lazy chunks, 30 tool-module mappings and 22
 * external imports are unchanged; no domain becomes eager. Both ceilings retain 200 B margin.
 *
 * Eager and total are separate on purpose. Total alone would let a change move a megabyte from a
 * lazy chunk into the cold-start set and report no regression at all.
 */
const EAGER_BYTES_CEILING = 6_137_751;
const TOTAL_BYTES_CEILING = 6_572_553;

let manifest: McpBundleManifest;
const temporaryPaths: string[] = [];
let bundleOutdir: string;
let launcherOutfile: string;
const coreFreshness = inspectCoreDistFreshness();
if (!coreFreshness.ok) {
  if (process.env.CI || process.env.SERAI_GATE) {
    throw new Error(`gate requires a built core dist: ${coreFreshness.message}`);
  }
  console.warn(`Skipping MCP bundle build and protocol parity: ${coreFreshness.message}`);
}

// One build for the whole file: the bundle is ~5 MB of inlined closure and rebuilding it per
// describe block would triple the suite's wall time for no additional coverage.
beforeAll(async () => {
  if (!coreFreshness.ok) return;
  // Domain authorities reach the full core graph. Load them only for the real bundle cases,
  // after the prerequisite verdict, so the missing/stale fixture probes pay no core import cost.
  // These are still the same runtime authorities; no domain list is copied into the test.
  const [{ HUB_TOOL_DOMAINS }, { PROXY_TOOL_DOMAIN }] = await Promise.all([
    import("../src/tool-domains.js"),
    import("../src/proxy-tools.js")
  ]);
  STATIC_DOMAINS = HUB_TOOL_DOMAINS.filter((domain) => domain !== PROXY_TOOL_DOMAIN);
  const root = temporaryDir("serai-mcp-bundle-");
  // Reproduce the package's runtime dependency resolution without writing into its dist.
  linkPackageNodeModules(root);
  bundleOutdir = join(root, "bundle");
  launcherOutfile = join(root, "mcp-launcher.mjs");
  manifest = await buildMcpBundle({ outdir: bundleOutdir, launcherOutfile, log: () => undefined });
}, 180_000);

function temporaryDir(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporaryPaths.push(path);
  return path;
}

/**
 * Link the package's real `node_modules` into a fixture directory. Windows gets a directory
 * junction: unlike a symlink it needs neither Developer Mode nor an elevated token, and Node
 * resolves modules through it the same way. The target is absolute, which a junction requires.
 */
function linkPackageNodeModules(directory: string): string {
  const link = join(directory, "node_modules");
  symlinkSync(join(packageRoot, "node_modules"), link, process.platform === "win32" ? "junction" : "dir");
  return link;
}

describe("fixture node_modules link", () => {
  it("resolves to the package's real node_modules, so fixtures load the same dependencies", () => {
    const link = linkPackageNodeModules(temporaryDir("serai-mcp-node-modules-link-"));

    expect(realpathSync(link)).toBe(realpathSync(join(packageRoot, "node_modules")));
    expect(existsSync(join(link, "esbuild", "package.json"))).toBe(true);
  });
});

afterAll(() => {
  for (const path of temporaryPaths) rmSync(path, { recursive: true, force: true });
});

interface RpcProbe {
  toolsListLine: string;
  toolNames: string[];
  stderr: string;
}

/**
 * Speak raw newline-delimited JSON-RPC over stdio and return the FIRST `tools/list` response line
 * verbatim. Deliberately not the MCP SDK client: the contract under test is bytes on the wire, and
 * a parsed-then-reserialized object would hide key ordering and any field the SDK normalizes.
 */
async function firstToolsList(args: string[]): Promise<RpcProbe> {
  const home = temporaryDir("serai-mcp-bundle-home-");
  // An unbound cwd (no .serai/config.json above it) keeps both runs on the identical scope path.
  const cwd = temporaryDir("serai-mcp-bundle-cwd-");
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  const child = spawn(process.execPath, args, {
    cwd,
    env: {
      ...parentEnv,
      HOME: home,
      NO_COLOR: "1",
      SERAI_MCP_SURFACE: "mcp",
      SERAI_RUNTIME_MODE: "demo",
      SERAI_STORE_PATH: "",
      SERAI_STORE_MODE: "",
      SERAI_CONTEXT_CACHE_PATH: "off",
      SERAI_MCP_ADVERTISE_FULL_CATALOG: "",
      SERAI_AGENT_TOKEN: "",
      SERAI_HUB_TOKEN: "",
      SERAI_HUB_TOKEN_SECRET: "",
      SUPABASE_JWT_SECRET: "",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: ""
    },
    stdio: ["pipe", "pipe", "pipe"]
  });

  let pending = "";
  const lines: string[] = [];
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    pending += String(chunk);
    let index = pending.indexOf("\n");
    while (index >= 0) {
      lines.push(pending.slice(0, index));
      pending = pending.slice(index + 1);
      index = pending.indexOf("\n");
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const awaitResponse = (id: number, timeoutMs: number): Promise<{ line: string; parsed: Record<string, unknown> }> =>
    new Promise((resolveResponse, rejectResponse) => {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed.id === id) {
              clearInterval(timer);
              resolveResponse({ line, parsed });
              return;
            }
          } catch {
            // Non-JSON stdout would be a protocol violation; the timeout below reports it.
          }
        }
        if (Date.now() - startedAt > timeoutMs) {
          clearInterval(timer);
          rejectResponse(new Error(`timed out waiting for JSON-RPC id ${id}; stderr: ${stderr.slice(0, 2000)}`));
        }
      }, 25);
    });

  try {
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "serai-mcp-bundle-parity", version: "1.0.0" }
      }
    })}\n`);
    await awaitResponse(1, 60_000);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    const response = await awaitResponse(2, 60_000);
    const result = (response.parsed as { result?: { tools?: Array<{ name: string }> } }).result;
    return {
      toolsListLine: response.line,
      toolNames: (result?.tools ?? []).map((tool) => tool.name),
      stderr
    };
  } finally {
    child.kill("SIGKILL");
  }
}

describe.skipIf(!coreFreshness.ok)("MCP bundle build", () => {
  it("core dist stayed fresh since the build prerequisite was checked", () => {
    // Detect a concurrent source change after collection; initial staleness is handled above.
    expect(inspectCoreDistFreshness()).toEqual(coreFreshness);
  });

  it("publishes the entry chunk, the launcher and a manifest that describes them", () => {
    expect(existsSync(join(bundleOutdir, MCP_BUNDLE_ENTRY_OUTPUT))).toBe(true);
    expect(existsSync(launcherOutfile)).toBe(true);
    expect(manifest.kind).toBe("serai-mcp-bundle-manifest.v1");
    expect(manifest.entry).toBe(MCP_BUNDLE_ENTRY_OUTPUT);
    expect(manifest.eagerChunks).toContain(MCP_BUNDLE_ENTRY_OUTPUT);
    // Non-vacuous: a build that emitted nothing would satisfy every "is absent" check below.
    expect(manifest.eagerBytes).toBeGreaterThan(0);
    expect(manifest.lazyBytes).toBeGreaterThan(0);
    expect(manifest.totalBytes).toBe(manifest.eagerBytes + manifest.lazyBytes);
    // The on-disk manifest is the artifact operators read; it must match the returned value.
    const onDisk = JSON.parse(readFileSync(join(bundleOutdir, "bundle-manifest.json"), "utf8")) as McpBundleManifest;
    expect(onDisk).toEqual(manifest);
  });

  it("keeps every static tool domain in a lazily-imported chunk", () => {
    const eager = new Set(manifest.eagerChunks);
    // Guard: every domain is actually represented, so "none are eager" cannot pass by omission.
    const unmapped = STATIC_DOMAINS.filter((domain) => manifest.toolModuleChunks[domain] === undefined);
    expect(unmapped).toEqual([]);
    const eagerDomains = STATIC_DOMAINS.filter((domain) => eager.has(manifest.toolModuleChunks[domain]!));
    expect(
      eagerDomains,
      "A tool domain rode into the bundle's cold-start chunk set. `splitting: true` is what keeps " +
        "`await import(\"./tools/<domain>.js\")` a real deferral in the bundle; without it the " +
        "server parses every domain's tool surface on every start."
    ).toEqual([]);
    expect(manifest.lazyChunks.length).toBeGreaterThanOrEqual(STATIC_DOMAINS.length);
  });

  it("keeps the eager tools/ helper eager and names it explicitly", () => {
    const eager = new Set(manifest.eagerChunks);
    const eagerHelpers = Object.keys(manifest.toolModuleChunks)
      .filter((name) => eager.has(manifest.toolModuleChunks[name]!))
      .sort();
    // This is the one src/tools/*.ts module that is legitimately on the startup graph. Pinning it
    // by name means a NEW eager tools/ module shows up as a failure instead of blending in.
    expect(eagerHelpers).toEqual(EAGER_TOOL_HELPERS);
    expect(STATIC_DOMAINS).not.toContain(EAGER_TOOL_HELPERS[0]);
  });

  it("collapses the workspace closure, leaving only Node builtins as import edges", () => {
    const nonBuiltin = manifest.externalImports.filter(
      (specifier) => !specifier.startsWith("node:") && !["buffer", "child_process", "fs", "path", "process"].includes(specifier)
    );
    expect(
      nonBuiltin,
      "Part of the workspace closure was not inlined. @serai/core, the MCP SDK and zod must be " +
        "bundled — an import edge left here means the bundle still pays module resolution for it."
    ).toEqual([]);
    // Positive control: the bundle really does link builtins, so the filter above saw a real list.
    expect(manifest.externalImports).toContain("node:module");
  });

  it.each([...MCP_BUNDLE_RUNTIME_REQUIRES])("resolves the runtime require %s from the emitted bundle", (specifier) => {
    const requireFromBundle = createRequire(pathToFileURL(join(bundleOutdir, MCP_BUNDLE_ENTRY_OUTPUT)));
    // This is the whole reason cedar/sqlite/gpt-tokenizer are direct dependencies of this package:
    // in the bundle `import.meta.url` is the output file, so core's createRequire resolves from
    // apps/mcp-server/node_modules, not packages/core/node_modules.
    expect(() => requireFromBundle.resolve(specifier)).not.toThrow();
  });

  it("inlines no native or wasm artifact into the output directory", () => {
    const emitted: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else emitted.push(relative(bundleOutdir, path));
      }
    };
    walk(bundleOutdir);
    expect(emitted.filter((name) => name.endsWith(".wasm") || name.endsWith(".node"))).toEqual([]);
    // The declared external list is what keeps it that way; an empty list would make this vacuous.
    expect(MCP_BUNDLE_EXTERNALS.length).toBeGreaterThan(0);
    expect(MCP_BUNDLE_EXTERNALS).toContain("@cedar-policy/cedar-wasm");
  });

  it("stays at or below the measured byte ratchets", () => {
    expect(
      manifest.eagerBytes,
      `The MCP bundle's cold-start chunk set is now ${manifest.eagerBytes} B, above the ` +
        `${EAGER_BYTES_CEILING} this ratchet pins. Move the new weight behind a dynamic import, or ` +
        "raise EAGER_BYTES_CEILING in the same commit with the reason startup needs it."
    ).toBeLessThanOrEqual(EAGER_BYTES_CEILING);
    expect(
      manifest.totalBytes,
      `The MCP bundle is now ${manifest.totalBytes} B in total, above the ${TOTAL_BYTES_CEILING} ` +
        "this ratchet pins. Raise TOTAL_BYTES_CEILING in the same commit with the reason."
    ).toBeLessThanOrEqual(TOTAL_BYTES_CEILING);
  });

  it("would report a domain as eager if code splitting were dropped (ratchet teeth)", async () => {
    const outdir = temporaryDir("serai-mcp-bundle-nosplit-");
    const outfile = join(outdir, "index.mjs");
    const result = await build({
      entryPoints: [MCP_BUNDLE_ENTRY],
      outfile,
      bundle: true,
      splitting: false,
      platform: "node",
      format: "esm",
      target: "node20",
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
      external: [...MCP_BUNDLE_EXTERNALS],
      logLevel: "silent",
      metafile: true
    });
    const outputs = Object.values(result.metafile?.outputs ?? {});
    expect(outputs).toHaveLength(1);
    const inputs = Object.keys(outputs[0]?.inputs ?? {}).map((input) => resolve(process.cwd(), input));
    const domainModules = STATIC_DOMAINS.map((domain) => join(packageRoot, "src", "tools", `${domain}.ts`));
    const inlined = domainModules.filter((path) => inputs.includes(path));
    // Without splitting every domain is inlined into the single eager output. That is exactly the
    // regression the previous assertion forbids — proving it is a real discriminator, not a
    // tautology about a build that happens to emit chunks.
    expect(inlined.length).toBe(domainModules.length);
  }, 180_000);
});

describe("mcpLauncherSource", () => {
  it("enables the compile cache before importing the bundle target", () => {
    const source = mcpLauncherSource("./bundle/index.mjs");
    const cachePosition = source.indexOf("enableCompileCache");
    const importPosition = source.indexOf("await import(targetUrl.href)");
    expect(cachePosition).toBeGreaterThan(-1);
    expect(importPosition).toBeGreaterThan(-1);
    // Ordering is the whole point: Node only caches what it compiles AFTER the call.
    expect(cachePosition).toBeLessThan(importPosition);
    expect(source.startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  it("resolves the target relative to the launcher, never to cwd", () => {
    const source = mcpLauncherSource("./bundle/index.mjs");
    expect(source).toContain('new URL("./bundle/index.mjs", import.meta.url)');
    expect(source).not.toContain("process.cwd()");
  });

  it("rewrites argv[1] so the target sees itself as the entry", () => {
    expect(mcpLauncherSource("./bundle/index.mjs")).toContain(
      "process.argv = [process.argv[0], fileURLToPath(targetUrl), ...process.argv.slice(2)]"
    );
  });

  it("resolves the FORCE_COLOR/NO_COLOR conflict before the target is imported", () => {
    const source = mcpLauncherSource("./bundle/index.mjs");
    const scrubPosition = source.indexOf("delete process.env.FORCE_COLOR");
    expect(scrubPosition).toBeGreaterThan(-1);
    expect(scrubPosition).toBeLessThan(source.indexOf("await import(targetUrl.href)"));
  });

  it.each([
    ["default", undefined, '".compile-cache"'],
    ["overridden", { compileCacheDir: "../.cache/mcp" }, '"../.cache/mcp"']
  ] as const)("uses the %s compile cache directory", (_label, options, expected) => {
    expect(mcpLauncherSource("./bundle/index.mjs", options)).toContain(expected);
  });

  it("escapes a target containing quotes instead of emitting broken source", () => {
    const source = mcpLauncherSource('./weird"name.mjs');
    expect(source).toContain('new URL("./weird\\"name.mjs", import.meta.url)');
  });

  it("decides an equal stamp by the settle window the CLI hook launcher uses", () => {
    expect(MCP_BUNDLE_TIE_SETTLE_MS).toBe(3_000);
    const source = mcpLauncherSource("./bundle/index.mjs");
    expect(source).toContain("bundleMtime > newestSource ||");
    expect(source).toContain(`bundleMtime === newestSource && Date.now() - bundleMtime >= ${MCP_BUNDLE_TIE_SETTLE_MS})`);
    expect(source).not.toContain(">= newestSource");
  });

  it("tolerates a runtime without enableCompileCache", () => {
    // Older Node has no enableCompileCache; the launcher must degrade, not throw.
    const source = mcpLauncherSource("./bundle/index.mjs");
    expect(source).toContain('typeof nodeModule.enableCompileCache === "function"');
    expect(source).toMatch(/} catch \{[\s\S]*?\}/);
  });
});

describe("MCP launcher runtime freshness", () => {
  function fixture() {
    const root = temporaryDir("serai-mcp-launcher-runtime-");
    const pkg = join(root, "apps", "mcp-server");
    const sourceDir = join(pkg, "src");
    const coreDir = join(root, "packages", "core", "src");
    const distDir = join(pkg, "dist");
    for (const dir of [sourceDir, coreDir, join(distDir, "bundle")]) mkdirSync(dir, { recursive: true });
    linkPackageNodeModules(pkg);
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(root, "packages", "core", "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(root, "tsconfig.base.json"), JSON.stringify({
      compilerOptions: { baseUrl: root, paths: { "@serai/core": ["packages/core/src/index.ts"] } }
    }));
    const source = join(sourceDir, "index.ts");
    const core = join(coreDir, "index.ts");
    const bundle = join(distDir, "bundle", "index.mjs");
    const launcher = join(distDir, "mcp-launcher.mjs");
    writeFileSync(source, 'import { marker } from "@serai/core"; const value: string = marker; console.log("source:" + value + ":" + process.argv[2]);');
    writeFileSync(core, 'export const marker = "current-core";');
    writeFileSync(bundle, 'console.log("bundle:" + process.argv[2]);');
    writeFileSync(launcher, mcpLauncherSource("./bundle/index.mjs"));
    for (const file of [source, core]) utimesSync(file, 1, 1);
    utimesSync(bundle, 2, 2);
    const run = () => spawnSync(process.execPath, [launcher, "argument"], {
      cwd: tmpdir(), encoding: "utf8", timeout: 30_000,
      env: { ...process.env, TSX_TSCONFIG_PATH: "deliberately-invalid-relative.json" }
    });
    return { root, pkg, sourceDir, coreDir, source, core, bundle, run };
  }

  it("uses a fresh bundle without diagnostics and preserves arguments", () => {
    const result = fixture().run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("bundle:argument");
    expect(result.stderr).not.toContain("[serai:mcp]");
  });

  it("accepts a bundle exactly at the source frontier", () => {
    const f = fixture();
    utimesSync(f.source, 2, 2);
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("bundle:argument");
    expect(result.stderr).not.toContain("[serai:mcp]");
  });

  it("still accepts a tie whose shared stamp settled moments ago", () => {
    const f = fixture();
    const settled = Date.now() / 1000 - 60;
    for (const file of [f.source, f.core, f.bundle]) utimesSync(file, settled, settled);
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("bundle:argument");
    expect(result.stderr).not.toContain("[serai:mcp]");
  });

  // A tie cannot order the edit and the build. While another write can still land on the shared
  // stamp the bundle must not be trusted. The stamp sits an hour ahead so the verdict does not
  // depend on how quickly the child starts: it is inside the unsettled window for the whole run.
  it.each(["source", "core"] as const)("reads a tie with %s as stale while the shared stamp is unsettled", (tree) => {
    const f = fixture();
    const unsettled = Math.floor(Date.now() / 1000) + 3_600;
    utimesSync(f[tree], unsettled, unsettled);
    utimesSync(f.bundle, unsettled, unsettled);
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("source:current-core:argument");
    expect(result.stderr.match(/\[serai:mcp\]/g)).toHaveLength(1);
    expect(result.stderr).toContain("bundle is stale or unavailable; loading current source");
  });

  it("trusts a strictly newer bundle however young its stamp is", () => {
    const f = fixture();
    const unsettled = Math.floor(Date.now() / 1000) + 3_600;
    utimesSync(f.source, unsettled, unsettled);
    utimesSync(f.bundle, unsettled + 1, unsettled + 1);
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("bundle:argument");
    expect(result.stderr).not.toContain("[serai:mcp]");
  });

  it("reads a bundle one tick older than an unsettled source as stale", () => {
    const f = fixture();
    const unsettled = Math.floor(Date.now() / 1000) + 3_600;
    utimesSync(f.source, unsettled, unsettled);
    utimesSync(f.bundle, unsettled - 1, unsettled - 1);
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("source:current-core:argument");
  });

  it("never runs the bundle when an existing source root cannot be traversed", () => {
    const f = fixture();
    rmSync(f.coreDir, { recursive: true });
    writeFileSync(f.coreDir, "not a directory");
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("bundle:");
    expect(result.stderr.match(/\[serai:mcp\]/g)).toHaveLength(1);
  });

  it.each(["source", "core"] as const)("falls back to current TypeScript once when %s is newer", (tree) => {
    const f = fixture();
    utimesSync(f[tree], 3, 3);
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    // Core also resolves from source: switching only the MCP entry would still serve old core dist.
    expect(result.stdout.trim()).toBe("source:current-core:argument");
    expect(result.stderr.match(/\[serai:mcp\]/g)).toHaveLength(1);
    expect(result.stderr).toContain("bundle is stale or unavailable; loading current source");
  });

  it("includes nested source files in the frontier", () => {
    const f = fixture();
    mkdirSync(join(f.coreDir, "nested"));
    const nested = join(f.coreDir, "nested", "change.ts");
    writeFileSync(nested, "export {};");
    utimesSync(nested, 3, 3);
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("source:current-core:argument");
  });

  it("falls back when the bundle is missing", () => {
    const f = fixture();
    rmSync(f.bundle);
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("source:current-core:argument");
    expect(result.stderr.match(/\[serai:mcp\]/g)).toHaveLength(1);
  });

  it("runs a packaged bundle with both source trees absent", () => {
    const f = fixture();
    rmSync(f.sourceDir, { recursive: true });
    rmSync(f.coreDir, { recursive: true });
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("bundle:argument");
    expect(result.stderr).not.toContain("[serai:mcp]");
  });

  it("reports a missing packaged bundle without attempting the unavailable source loader", () => {
    const f = fixture();
    rmSync(f.sourceDir, { recursive: true });
    rmSync(f.coreDir, { recursive: true });
    rmSync(f.bundle);
    // A production package has no tsx devDependency; remove only the fixture symlink.
    rmSync(join(f.pkg, "node_modules"));
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "[serai:mcp] bundle is stale or unavailable and source entry is missing; rebuild or reinstall the MCP package.\n"
    );
  });
});

describe("inspectCoreDistFreshness", () => {
  function fixture(distNewer: boolean, options: { withDist?: boolean } = {}): string {
    const root = temporaryDir("serai-mcp-core-freshness-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export const a = 1;\n", "utf8");
    const srcTime = new Date("2026-09-16T12:00:00.000Z");
    utimesSync(join(root, "src", "index.ts"), srcTime, srcTime);
    if (options.withDist !== false) {
      mkdirSync(join(root, "dist"), { recursive: true });
      writeFileSync(join(root, "dist", "index.js"), "export const a = 1;\n", "utf8");
      const distTime = new Date(distNewer ? "2026-09-16T12:00:01.000Z" : "2026-09-16T11:59:59.000Z");
      utimesSync(join(root, "dist", "index.js"), distTime, distTime);
    }
    return root;
  }

  it("accepts a dist built after src", () => {
    expect(inspectCoreDistFreshness(fixture(true))).toEqual({ ok: true });
  });

  it("refuses a dist older than src with an actionable message", () => {
    const verdict = inspectCoreDistFreshness(fixture(false));
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.message).toMatch(
      /REFUSING to bundle: packages\/core\/dist is older than packages\/core\/src/
    );
    expect(verdict.ok === false && verdict.message).toMatch(/pnpm --filter @serai\/core build/);
  });

  it("refuses a missing dist directory", () => {
    const verdict = inspectCoreDistFreshness(fixture(true, { withDist: false }));
    expect(verdict.ok).toBe(false);
  });

  it("accepts a dist-only image stage when core source is absent", () => {
    const root = fixture(true);
    rmSync(join(root, "src"), { recursive: true });
    expect(inspectCoreDistFreshness(root)).toEqual({ ok: true });
  });

  it("refuses empty dist even when source is absent", () => {
    const root = temporaryDir("serai-mcp-core-empty-dist-");
    mkdirSync(join(root, "dist"));
    const verdict = inspectCoreDistFreshness(root);
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.message).toContain("packages/core/dist is empty or missing");
    expect(verdict.ok === false && verdict.message).not.toContain("older than packages/core/src");
  });

  it("fails closed when source exists but is not a readable directory", () => {
    const root = fixture(true);
    rmSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src"), "not a source directory");
    expect(inspectCoreDistFreshness(root).ok).toBe(false);
  });

  it("fails closed when core src cannot be read at all", () => {
    const root = temporaryDir("serai-mcp-core-freshness-empty-");
    // Neither tree exists: a dist-only stage still needs nonempty built output.
    const verdict = inspectCoreDistFreshness(root);
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.message).toContain("packages/core/dist is empty or missing");
    expect(verdict.ok === false && verdict.message).toContain("pnpm --filter @serai/core build");
  });
});

describe.skipIf(!coreFreshness.ok)("MCP bundle protocol parity", () => {
  it("serves a byte-identical first tools/list from source and from the bundle launcher", async () => {
    // Guards: both entrypoints exist before any comparison, so a missing file cannot pass as parity.
    expect(existsSync(SOURCE_ENTRY)).toBe(true);
    expect(existsSync(TSX_LOADER)).toBe(true);
    expect(existsSync(launcherOutfile)).toBe(true);

    const source = await firstToolsList(["--import", pathToFileURL(TSX_LOADER).href, SOURCE_ENTRY]);
    // This isolated layout has no source frontier: parity exercises the bundle arm.
    // The production relative layout and fallback are covered by runtime freshness fixtures.
    const bundled = await firstToolsList([launcherOutfile]);

    // Non-vacuous: a run that advertised nothing would otherwise "match" trivially.
    expect(source.toolNames.length).toBeGreaterThan(0);
    expect(source.toolNames).toContain("hub_session_start");
    expect(bundled.toolNames).toEqual(source.toolNames);
    expect(
      bundled.toolsListLine,
      "The bundle's first tools/list differs from the source run. Schemas, annotations, ordering " +
        "and descriptions are all inside these bytes: the bundle must not change the advertised " +
        "surface by so much as a key order."
    ).toBe(source.toolsListLine);
    expect(Buffer.byteLength(bundled.toolsListLine, "utf8")).toBe(
      Buffer.byteLength(source.toolsListLine, "utf8")
    );
    // Both postures must report the same lazy exposure, so parity is not bought by publishing
    // the full catalog on one side.
    for (const probe of [source, bundled]) {
      expect(probe.stderr).toContain('"exposureMode":"lazy"');
    }
  }, 180_000);
});
