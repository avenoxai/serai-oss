import {
  applyFreshConnectStoreDefault,
  applyRepositoryStoreAuthority,
  CONNECT_VERIFICATION_TASK,
  CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE,
  InMemoryHubStore,
  MirrorSnapshotStore,
  createEmptyDataset,
  createReceipt,
  createRuntimeStore,
  currentLatencyTracer,
  demoDataset,
  invalidateMirrorSnapshotForRulesChange,
  invalidateMirrorSnapshotForTuningChange,
  loadMirrorSnapshot,
  malformedHubDatasetCollection,
  persistSkillForgeEvaluationOnHostStore,
  retryTransientHydration,
  assertContextReadHydrationPlan,
  enforceContextReadRequirements,
  sha256
} from "@serai/core";
import type {
  AgentSurface,
  ContextSource,
  ContextReadRequirements,
  HubStore,
  HubStoreHydrationFacetName,
  MirrorSnapshotFile,
  SkillForgeEvaluation,
  TransientHydrationRetryOptions
} from "@serai/core";
import { harnessEventByCommand } from "./harness-hook.js";
import { cliRuntimeEntry } from "./runtime-entry-state.js";
import { applyPlainVerbScopedLocalStore, projectBindingFromCwd, resolveSeraiCacheDir } from "./agent-config.js";
import { mirrorHasGoverningHarnessProfile, mirrorHasRequiredHookKernel, resolveHookMirrorScope, resolveHookMirrorSurface } from "./hook-mirror-readiness.js";
import {
  attachMirrorHydrationEnvelope,
  resolveMirrorReadStore,
  type MirrorReadHydrationEnvelope,
  type MirrorReadStoreResolution
} from "./mirror-reads.js";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { applyDirectSyncDaemonSupabaseTimeoutEnv } from "./sync-daemon-ensure.js";
import { resolveAgentEnrollmentWithCache } from "./enrollment-cache.js";
import {
  pendingRuntimeStoreInitialization,
  type RuntimeStoreInitialization
} from "./hook-mirror-readiness.js";

// Direct `hub sync-daemon` launches construct the client before dispatch; apply its timeout first.
applyDirectSyncDaemonSupabaseTimeoutEnv();

/**
 * True when argv invokes a constant-fire harness hook subcommand that should read
 * from the local mirror (PreToolUse/PostToolUse/UserPromptSubmit/Stop/PreCompact/
 * subagent lifecycle). The legacy SessionStart hook verb (`hook-start`) is deliberately
 * EXCLUDED: it runs on the network store to (re)seed the mirror. Scans every argv
 * token so it holds across all hook install shapes (hub-on-PATH, `tsx src`,
 * `node dist`, dev-hook.mjs). Exported as a test seam.
 */
export function isMirrorHookCommand(argv: readonly string[]): boolean {
  return argv.some(
    (token) => token !== "hook-start" && Object.prototype.hasOwnProperty.call(harnessEventByCommand, token)
  );
}

const HOME_DIR_FLAG = "--homeDir";

/**
 * The home directory an invocation's `~/.serai` side effects belong to.
 *
 * `--homeDir` scopes every other filesystem effect of a run, but the enrollment cache — the
 * one place that persists cross-run identity state — resolved its home from `homedir()`, so a
 * `--homeDir` run still READ and WROTE the operator's real `~/.serai/enrollment-cache/`
 * (CD-26). That made a scoped run neither hermetic nor reproducible, and it made the token
 * home and the cache home of a single invocation disagree.
 *
 * The flag is read straight off argv rather than threaded in from a call site because the
 * store proxy is constructed at import time, before oclif parses flags, and because the
 * enrollment seam is reached from more than one dispatcher.
 *
 * The scan STOPS at a bare `--` because oclif's parser does (`parsingFlags = false`): past
 * that point `flags.homeDir` is undefined, so every other home in the run — the token home
 * (index.ts), the binding home, the harness home — is the ambient one, and honouring a
 * forwarded `--homeDir` here would recreate CD-26's token-home/cache-home disagreement in the
 * opposite direction. `hub fleet remote --host h -- launch --homeDir <path>` is the shipped
 * caller: it requires the terminator and forwards the remainder to ANOTHER machine, so that
 * path is not even a local home.
 *
 * Residual gap, accepted: the scan is context-free, so a `--homeDir` that is the VALUE of
 * another option (`hub memory add --text --homeDir …`) is still read as the flag. Closing it
 * needs flag-aware parsing this seam cannot do before oclif runs; the terminator is the case
 * with a real shipped caller.
 *
 * Exported as a test seam.
 */
export function resolveAuthHomeDir(argv: readonly string[] = process.argv): string {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    // oclif stops parsing flags here, so anything after it is another command's argv.
    if (token === "--") return homedir();
    if (token === HOME_DIR_FLAG) {
      const value = argv[index + 1];
      // A flag with no value is an oclif parse error, not our decision to guess at.
      return value !== undefined && !value.startsWith("-") && value.trim() ? value : homedir();
    }
    if (token !== undefined && token.startsWith(`${HOME_DIR_FLAG}=`)) {
      const value = token.slice(HOME_DIR_FLAG.length + 1);
      return value.trim() ? value : homedir();
    }
  }
  return homedir();
}

function isSessionStartCommand(argv: readonly string[]): boolean {
  const command = argv[0];
  return command === "session-start" || command === "start";
}

export function sessionStartSupabaseTimeoutCapMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SERAI_SESSION_START_SUPABASE_TIMEOUT_MS);
  // Four seconds tolerates one fast keyed-lookup timeout plus retry; 1.5s could not survive queueing.
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 4_000;
}

export function capSessionStartSupabaseTimeout(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!isSessionStartCommand(argv)) return;
  const cap = sessionStartSupabaseTimeoutCapMs(env);
  const current = Number(env.SERAI_SUPABASE_TIMEOUT_MS);
  if (!Number.isFinite(current) || current <= 0 || current > cap) {
    env.SERAI_SUPABASE_TIMEOUT_MS = String(cap);
  }
}

export function shouldUseWarmMirrorForSessionStart(argv: readonly string[], root: string): boolean {
  return sessionStartWarmMirror(argv, root) !== undefined;
}

/**
 * HUBREV-P4 SessionStart fast path: the warm-mirror check parses `snapshot.json` (tens of MB on a
 * dogfood machine) to prove it is ready, and store construction used to parse it a second time.
 * Return the parse so the store adopts it (`MirrorSnapshotStoreOptions.preloaded`, which
 * re-validates the header), mirroring what the slim hook path already does. `undefined` means the
 * warm mirror does not apply.
 */
function sessionStartWarmMirror(argv: readonly string[], root: string): { file: MirrorSnapshotFile } | undefined {
  if (!isSessionStartCommand(argv)) return undefined;
  const probe = probeProjectMirrorSnapshot(root, argv);
  return probe?.ready && probe.file ? { file: probe.file } : undefined;
}

/**
 * Full oclif harness commands receive their authoritative filesystem root on stdin.
 * Keep the runtime unconstructed until the adapter parses that payload; otherwise
 * importing index.ts while the harness process happens to start in repo A opens A's
 * mirror/JSONL store before the event identifies repo B.
 */
export function isFullHarnessRuntimeCommand(argv: readonly string[]): boolean {
  const harness = argv.some((token) => token === "--harness" || token === "--harness=true");
  if (!harness) return false;
  return argv.some(
    (token) => token === "session-start" || token === "start" || Object.prototype.hasOwnProperty.call(harnessEventByCommand, token)
  );
}

// Demo seeding is opt-in: production runtime carries no demo gravity, so a scope
// miss fails closed against an empty store instead of silently reading ws_demo
// (dogfood-recon R3). Set SERAI_RUNTIME_MODE=demo to seed the demo dataset.
export const runtimeSeed = process.env.SERAI_RUNTIME_MODE === "demo" ? demoDataset : undefined;

function mirrorSnapshotOptionsFromProjectBinding(root: string, argv: readonly string[] = process.argv) {
  const expectedScope = resolveHookMirrorScope(argv, projectBindingFromCwd(root));
  return expectedScope ? { expectedScope } : undefined;
}

function probeProjectMirrorSnapshot(root: string, argv: readonly string[] = process.argv): { ready: boolean; file?: MirrorSnapshotFile } | undefined {
  const mirrorDir = resolveSeraiCacheDir(root);
  const expectedScope = resolveHookMirrorScope(argv, projectBindingFromCwd(root));
  if (!mirrorDir || !expectedScope) return undefined;
  const loaded = loadMirrorSnapshot(mirrorDir, { expectedScope });
  // Same verdict as the slim hook probe and the store itself: a snapshot whose collection is
  // present but not an array is a cold mirror, whatever its kernel looks like.
  const snapshot = loaded && malformedHubDatasetCollection(loaded.dataset) === undefined ? loaded : undefined;
  const ready = Boolean(
    snapshot
    && mirrorHasRequiredHookKernel(snapshot.dataset, expectedScope, argv)
    && mirrorHasGoverningHarnessProfile(snapshot.dataset, expectedScope, resolveHookMirrorSurface(argv))
  );
  return { ready, ...(snapshot ? { file: snapshot } : {}) };
}

function hasValidProjectMirrorSnapshot(root: string, argv: readonly string[] = process.argv): boolean {
  return probeProjectMirrorSnapshot(root, argv)?.ready === true;
}

/**
 * Called after `tuning:activate` succeeds on the durable store: the repo-local
 * warm mirror (when it belongs to the activated workspace) must not serve
 * another session-start or hook boot with pre-activation tuning — the snapshot
 * validity checks above cannot see a revision activated after the snapshot was
 * written. Best-effort: no local mirror, a foreign-workspace snapshot, or an
 * unlink failure just means the next boot pays the durable-store path.
 */
export function invalidateSessionStartMirrorForTuningChange(
  activatedWorkspaceId: string,
  root: string = process.cwd()
): boolean {
  const mirrorDir = resolveSeraiCacheDir(root);
  if (!mirrorDir) return false;
  return invalidateMirrorSnapshotForTuningChange(mirrorDir, { workspaceId: activatedWorkspaceId });
}

/** Drop the scope-owned warm boot after a durable mode or harness-profile rule write. */
export function invalidateSessionStartMirrorForRulesChange(
  changedWorkspaceId: string,
  root: string = process.cwd()
): boolean {
  const mirrorDir = resolveSeraiCacheDir(root);
  if (!mirrorDir) return false;
  return invalidateMirrorSnapshotForRulesChange(mirrorDir, { workspaceId: changedWorkspaceId });
}

/**
 * Harness-profile rules are part of the warm hook/session-start kernel just like tuning. Reuse
 * the protected snapshot removal path so a successful mode change cannot leave the next process
 * serving the previous skills, MCP, activation, or testing-stage posture.
 */
export function invalidateSessionStartMirrorForHarnessProfileChange(
  changedWorkspaceId: string,
  root: string = process.cwd()
): boolean {
  return invalidateSessionStartMirrorForTuningChange(changedWorkspaceId, root);
}

/**
 * A semantically ready snapshot serves every constant-fire hook. When the cache
 * is cold, only the two blocking decision hooks stay offline: native tools can
 * still be classified locally, while possibly-governed tools retain the binding
 * fail-closed floor. Lifecycle hooks keep the prior completeness gate and may
 * seed from the durable runtime rather than treating an empty dataset as state.
 */
export function shouldAutoUseMirrorForHook(argv: readonly string[], root: string): boolean {
  if (!isMirrorHookCommand(argv)) return false;
  if (hasValidProjectMirrorSnapshot(root, argv)) return true;
  const coldDecisionHook = argv.some((token) => token === "hook-pretool" || token === "hook-permission-request");
  return Boolean(
    coldDecisionHook &&
    resolveSeraiCacheDir(root) &&
    resolveHookMirrorScope(argv, projectBindingFromCwd(root))
  );
}

/** Testable mirror-mode resolution; `undefined` means keep durable-store precedence. */
export function resolveHookStoreMode(
  argv: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (env.SERAI_STORE_MODE !== undefined) return env.SERAI_STORE_MODE;
  return shouldAutoUseMirrorForHook(argv, root) ? "mirror" : undefined;
}

// Lazily constructed by initializeRuntimeStoreForRoot: full-harness commands learn
// their authoritative filesystem root from the stdin payload, so the live store
// (and its repo-local mirror) must not bind to process.cwd() at import time.
let liveRuntimeStore: HubStore | undefined;
let selectedRuntimeStore: HubStore | undefined;
let selectedAuthStore: HubStore | undefined;
let selectedAuthoritativeReadStore: HubStore | undefined;
let selectedMirrorHydration: MirrorReadHydrationEnvelope | undefined;

function requireSelectedStore(): HubStore {
  if (!selectedRuntimeStore) {
    throw new Error("Runtime store not initialized; initializeRuntimeStoreForRoot(root) must run before store access.");
  }
  return selectedRuntimeStore;
}

function requireLiveStore(): HubStore {
  if (!liveRuntimeStore) {
    throw new Error("Runtime store not initialized; initializeRuntimeStoreForRoot(root) must run before store access.");
  }
  return liveRuntimeStore;
}

// Authentication must never be satisfiable by the locally-writable mirror
// snapshot: the hook projection deliberately omits agent_enrollments (token
// hashes do not belong in a plaintext cache file), and even if it carried
// them, trusting a file an attacker can rewrite would let a forged snapshot
// mint an identity. Every enrollment-class method therefore resolves against
// the LIVE store even while a command is being served from the mirror. Enrollment
// resolution is the one exception to "one keyed lookup per invocation": its proxy
// seam checks the short-lived hashed-token cache before a retried live lookup.
const AUTH_LIVE_METHODS = new Set<PropertyKey>([
  "enrollAgent",
  "resolveAgentEnrollment",
  "resolveAgentEnrollmentPoint",
  "reissueClaimCode",
  "listAgentEnrollments",
  "revokeAgentEnrollment"
]);

// A mirror-backed read keeps snapshot() local, but a miss may only be arbitrated by a
// recognized system-of-record backend. Without one, these properties fall through to the
// selected mirror so its original plain not-found contract remains network-free.
const AUTHORITATIVE_READ_LIVE_METHODS = new Set<PropertyKey>([
  "readWorkflowTaskPoint",
  "readDelegationMessagePoint"
]);

// Mirror-served reads whose answer must come from the system of record, not the snapshot: an
// exact receipt id can be older than the mirror's hydration window, and a ledger-window count
// is the completeness authority that a mirror would only ever compare against itself (and so
// always report complete). Without a durable authority each keeps the mirror's own honest
// contract instead of a point-read stub: the mirror has no exact receipt lookup (the audit
// command refuses), and the count throws (the adoption projection reports completeness unknown).
const MIRROR_AUTHORITY_READ_METHODS = new Set<PropertyKey>([
  "ensureScopedReceiptLoadedById",
  "countLedgerWindow"
]);
const MIRROR_LEDGER_COUNT_UNAVAILABLE =
  "Ledger window counts need a durable system-of-record backend; a mirror snapshot cannot vouch for its own completeness.";
const DELEGATION_POINT_READ_AUTHORITY_PROPERTY = "delegationPointReadsAuthoritative";

/** Only durable backends that can be the source of a mirror snapshot may arbitrate its misses. */
function mirrorSystemOfRecordStore(store: HubStore): HubStore | undefined {
  const backendKind = store.capabilities.backendKind;
  return backendKind === "supabase" || backendKind === "jsonl" ? store : undefined;
}

// Preserve the long-standing `runtimeStore` export and every existing handler
// signature while allowing one command-local selection before dispatch. Methods
// bind to the proxy so nested `this.*` calls continue through the selected store
// (including the mirror-read write guard). The proxy target is a placeholder:
// every access routes through the selected/live stores, which stay unconstructed
// until initializeRuntimeStoreForRoot learns the authoritative root.
let runtimeStoreProxy: HubStore;
function readRuntimeStoreProperty(property: PropertyKey): unknown {
  // Inspecting the method surface must not open a store. Invocation still
  // requires the command's selected root; the prototype supplies names only.
  if (!selectedRuntimeStore && typeof Reflect.get(InMemoryHubStore.prototype, property) === "function") {
    return (...args: unknown[]) => {
      requireSelectedStore();
      return Reflect.apply(readRuntimeStoreProperty(property) as (...args: unknown[]) => unknown, runtimeStoreProxy, args);
    };
  }
  if (property === DELEGATION_POINT_READ_AUTHORITY_PROPERTY) {
    // The marker means "this proxy's point read reaches an authority its own snapshot() can
    // lag" — the mirror topology. When the selected store IS the system of record (a plain
    // JSONL or Supabase runtime), the point read scans the very dataset snapshot() returns,
    // so declaring it authoritative is a lie. Harmless while the only consumer was a
    // redundant re-scan; NOT harmless once a polling caller uses the same marker to decide
    // whether to refresh: on JSONL the poll refresh is the only thing that folds a peer
    // process's append in (`syncFromDisk`), so skipping it made `task ask --wait` unable to
    // ever observe an answer. Supabase keeps its short-circuit through `backendKind`.
    return selectedAuthoritativeReadStore !== undefined
      && selectedAuthoritativeReadStore !== selectedRuntimeStore;
  }
  if (AUTH_LIVE_METHODS.has(property)) {
    const authStore = selectedAuthStore ?? requireLiveStore();
    const authValue = Reflect.get(authStore, property, authStore) as unknown;
    if (property === "resolveAgentEnrollment" && typeof authValue === "function") {
      return (tokenHash: string) => resolveAgentEnrollmentWithCache({
        tokenHash,
        homeDir: resolveAuthHomeDir(),
        resolveLive: (hash) => (authValue as HubStore["resolveAgentEnrollment"]).call(authStore, hash)
      });
    }
    return typeof authValue === "function" ? authValue.bind(authStore) : authValue;
  }
  if (property === "retrievalMaintenanceDue") {
    // Status may be mirror-served, but the local snapshot has no durable
    // maintenance stamp. Resolve this one read against the live backend.
    const liveStore = selectedAuthStore ?? requireLiveStore();
    const value = Reflect.get(liveStore, property, liveStore) as unknown;
    return typeof value === "function" ? value.bind(liveStore) : value;
  }
  if (MIRROR_AUTHORITY_READ_METHODS.has(property) && selectedMirrorHydration) {
    if (selectedAuthoritativeReadStore) {
      const authoritativeValue = Reflect.get(
        selectedAuthoritativeReadStore,
        property,
        selectedAuthoritativeReadStore
      ) as unknown;
      return typeof authoritativeValue === "function"
        ? authoritativeValue.bind(selectedAuthoritativeReadStore)
        : authoritativeValue;
    }
    if (property === "countLedgerWindow") {
      return async () => { throw new Error(MIRROR_LEDGER_COUNT_UNAVAILABLE); };
    }
  }
  if (AUTHORITATIVE_READ_LIVE_METHODS.has(property) && selectedAuthoritativeReadStore) {
    const authoritativeValue = Reflect.get(
      selectedAuthoritativeReadStore,
      property,
      selectedAuthoritativeReadStore
    ) as unknown;
    return typeof authoritativeValue === "function"
      ? authoritativeValue.bind(selectedAuthoritativeReadStore)
      : authoritativeValue;
  }
  if (AUTHORITATIVE_READ_LIVE_METHODS.has(property) && selectedMirrorHydration) {
    // A mirror cannot confirm its own miss. When the process has no
    // recognized durable authority (Supabase/JSONL), preserve retryability
    // instead of routing the point read back into the same stale snapshot.
    return async () => ({
      state: "unavailable" as const,
      committed: false,
      retryable: true,
      failure: "Mirror point read has no recognized system-of-record backend; retry after durable authority is available."
    });
  }
  const store = requireSelectedStore();
  const value = Reflect.get(store, property, store) as unknown;
  return typeof value === "function" ? value.bind(runtimeStoreProxy) : value;
}
runtimeStoreProxy = new Proxy({} as HubStore, {
  get(target, property) {
    if (Object.hasOwn(target, property)) return Reflect.get(target, property);
    return readRuntimeStoreProperty(property);
  },
  set(target, property, value) {
    if (Object.hasOwn(target, property) || !selectedRuntimeStore) return Reflect.set(target, property, value);
    const store = requireSelectedStore();
    return Reflect.set(store, property, value, store);
  },
  has(target, property) {
    return Reflect.has(target, property) || Reflect.has(selectedRuntimeStore ?? InMemoryHubStore.prototype, property);
  },
  deleteProperty(target, property) {
    if (Object.hasOwn(target, property)) return Reflect.deleteProperty(target, property);
    return selectedRuntimeStore ? Reflect.deleteProperty(selectedRuntimeStore, property) : true;
  }
});

export const runtimeStore = runtimeStoreProxy;

export const CLI_MIRROR_FIRST_WRITES_ENV = "SERAI_CLI_MIRROR_FIRST_WRITES";

export type MirrorFirstWriteCommand = "scratchpad:write" | "report-tool-issue" | "memory:record";

let selectedMirrorFirstWriteCommand: MirrorFirstWriteCommand | undefined;

export function isSelectedMirrorFirstWrite(command: MirrorFirstWriteCommand): boolean {
  return selectedMirrorFirstWriteCommand === command;
}

/**
 * A memory ADD selects the mirror only as a CANDIDATE: whether the governed invoke would run it
 * without an approval depends on the authenticated actor, which exists only after scope
 * resolution. When that admission refuses the outbox, the command returns to the live store
 * (the caller hydrates it) and takes today's governed invoke, exactly as with the flag off.
 */
export function releaseMirrorFirstWriteSelection(): HubStore {
  const liveStore = selectedAuthStore ?? requireLiveStore();
  selectedRuntimeStore = liveStore;
  selectedMirrorFirstWriteCommand = undefined;
  selectedMirrorHydration = undefined;
  return liveStore;
}

function liveTrackingStore(): RuntimeStoreExtras {
  return (selectedAuthStore ?? requireLiveStore()) as RuntimeStoreExtras;
}

/** Backend of the live store behind any mirror selection (the store a fallback would write). */
export function liveStoreBackendKind(): string {
  return liveTrackingStore().capabilities.backendKind;
}

/** Honest-write tracking bound to the LIVE store, for a mirror candidate that may fall back. */
export function beginLiveTrackedWriteBatch(): unknown {
  return liveTrackingStore().beginTrackedWriteBatch?.();
}

export function consumeLiveTrackedWriteBatch(token: unknown) {
  if (token === undefined) return undefined;
  return liveTrackingStore().consumeTrackedWriteBatch?.(token);
}

// Flags whose semantics live only on the live governed path: priors are revision-checked, an
// approval id is consumed by the approval gate, and a run id is metered by the session budget.
const LIVE_ONLY_MEMORY_WRITE_FLAGS = ["--memoryPriors", "--approvalId", "--runId"] as const;

export type MirrorFirstWriteStoreResolution =
  | {
      store: HubStore;
      servedFromMirror: false;
      reason:
        | "command-not-allowlisted"
        | "disabled"
        | "scope-unresolved"
        | "mirror-dir-unavailable"
        | "snapshot-unavailable";
    }
  | {
      store: HubStore;
      servedFromMirror: true;
      command: MirrorFirstWriteCommand;
      durability: "pending-sync";
    };

export function mirrorFirstWriteCommandKey(
  command: string,
  argv: readonly string[] = []
): MirrorFirstWriteCommand | undefined {
  if (command === "memory" || command === "memory:record") {
    const flagIndex = argv.findIndex((arg) => arg === "--operation" || arg.startsWith("--operation="));
    const rawOperation = flagIndex < 0 ? "ADD" : argv[flagIndex] === "--operation"
      ? argv[flagIndex + 1]
      : argv[flagIndex]!.slice("--operation=".length);
    if (String(rawOperation).toUpperCase() !== "ADD") return undefined;
    const liveOnly = argv.some((arg) =>
      LIVE_ONLY_MEMORY_WRITE_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`))
    );
    return liveOnly ? undefined : "memory:record";
  }
  if (command === "report-tool-issue") return "report-tool-issue";
  if (command !== "scratchpad") return undefined;
  const subcommand = argv[1] && !argv[1].startsWith("--") ? argv[1] : "list";
  return subcommand === "write" ? "scratchpad:write" : undefined;
}

export interface ResolveMirrorFirstWriteStoreInput {
  command: string;
  argv?: readonly string[];
  root?: string;
  workspaceId?: string;
  projectId?: string;
  mirrorDir?: string;
  env?: NodeJS.ProcessEnv;
  liveStore: HubStore;
}

/**
 * Routes only already-outbox-captured append-only CLI writes to a healthy local
 * mirror. Identity remains on the live store through runtimeStoreProxy.
 */
export function resolveMirrorFirstWriteStore(
  input: ResolveMirrorFirstWriteStoreInput
): MirrorFirstWriteStoreResolution {
  const command = mirrorFirstWriteCommandKey(input.command, input.argv);
  if (!command) {
    return { store: input.liveStore, servedFromMirror: false, reason: "command-not-allowlisted" };
  }

  const mirrorFirstSwitch = (input.env ?? process.env)[CLI_MIRROR_FIRST_WRITES_ENV]?.trim().toLowerCase() ?? "";
  // Feedback intake (scratchpad write, report-tool-issue) is default-on and the switch is a kill
  // switch for it. A memory ADD candidate keeps the default-off posture its admission and replay
  // contract shipped under: it needs the switch explicitly on.
  const enabled = command === "memory:record"
    ? ["1", "true", "on"].includes(mirrorFirstSwitch)
    : !["0", "false", "off"].includes(mirrorFirstSwitch);
  if (!enabled) {
    return { store: input.liveStore, servedFromMirror: false, reason: "disabled" };
  }
  if (!input.workspaceId) {
    return { store: input.liveStore, servedFromMirror: false, reason: "scope-unresolved" };
  }

  const mirrorDir = input.mirrorDir ?? resolveSeraiCacheDir(input.root ?? initializedRuntimeRoot ?? process.cwd());
  if (!mirrorDir) {
    return { store: input.liveStore, servedFromMirror: false, reason: "mirror-dir-unavailable" };
  }

  const expectedScope = {
    workspaceId: input.workspaceId,
    ...(input.projectId ? { projectId: input.projectId } : {})
  };
  const snapshot = loadMirrorSnapshot(mirrorDir, { expectedScope });
  if (
    !snapshot
    || !mirrorHasRequiredHookKernel(snapshot.dataset, expectedScope, input.argv ?? [])
  ) {
    return { store: input.liveStore, servedFromMirror: false, reason: "snapshot-unavailable" };
  }

  const store = new MirrorSnapshotStore(createEmptyDataset(), mirrorDir, {
    expectedScope,
    contractHash: snapshot.contractHash,
    clone: false,
    preloaded: snapshot
  });
  // The kernel check above is about `snapshot`. The store re-validates that hand-off and reads the
  // file again when it rejects it (a legacy header does), so route the write here only when the
  // store booted from that same generation, never one a replaced or vanished file left cold.
  if (store.mirrorSyncedAt !== snapshot.syncedAt) {
    return { store: input.liveStore, servedFromMirror: false, reason: "snapshot-unavailable" };
  }

  return {
    store,
    servedFromMirror: true,
    command,
    durability: "pending-sync"
  };
}

export type RuntimeStoreResolution = MirrorReadStoreResolution | MirrorFirstWriteStoreResolution;

export interface ResolveStoreForCommandInput {
  command: string;
  argv?: readonly string[];
  root?: string;
  workspaceId?: string;
  projectId?: string;
  mirrorDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Test seam; production always falls back to the process's original live store. */
  liveStore?: HubStore;
}

export function resolveStoreForCommand(input: ResolveStoreForCommandInput): RuntimeStoreResolution {
  const fallbackStore = input.liveStore ?? requireLiveStore();
  const mirrorWriteResolution = resolveMirrorFirstWriteStore({
    command: input.command,
    argv: input.argv,
    root: input.root,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    mirrorDir: input.mirrorDir,
    env: input.env,
    liveStore: fallbackStore
  });
  const resolution = !mirrorWriteResolution.servedFromMirror && mirrorWriteResolution.reason === "command-not-allowlisted"
    ? resolveMirrorReadStore({
        command: input.command,
        argv: input.argv,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        mirrorDir: input.mirrorDir ?? resolveSeraiCacheDir(input.root ?? initializedRuntimeRoot ?? process.cwd()),
        liveStore: fallbackStore,
        env: input.env,
        now: input.now
      })
    : mirrorWriteResolution;
  selectedRuntimeStore = resolution.store;
  selectedMirrorFirstWriteCommand = mirrorWriteResolution.servedFromMirror
    ? mirrorWriteResolution.command
    : undefined;
  selectedAuthStore = fallbackStore;
  selectedAuthoritativeReadStore = mirrorSystemOfRecordStore(fallbackStore);
  selectedMirrorHydration = resolution.servedFromMirror && "hydration" in resolution
    ? resolution.hydration
    : undefined;
  return resolution;
}

export function attachMirrorReadEnvelope(payload: unknown): unknown {
  return attachMirrorHydrationEnvelope(payload, selectedMirrorHydration);
}

export function currentMirrorReadHydration(): MirrorReadHydrationEnvelope | undefined {
  return selectedMirrorHydration;
}

export type RuntimeStoreExtras = HubStore & {
  getContextFromSnapshotAsync?: (input: Parameters<HubStore["getContext"]>[0], options?: { shouldPersist?: () => boolean; signal?: AbortSignal }) => Promise<ReturnType<HubStore["getContext"]>>;
  refresh?: (
    input?: { workspaceId?: string; projectId?: string },
    options?: {
      sections?: HubStoreHydrationFacetName[];
      degradeOnError?: boolean;
      requiredSections?: HubStoreHydrationFacetName[];
      transientRetry?: TransientHydrationRetryOptions;
    }
  ) => Promise<unknown>;
  flush?: () => Promise<void>;
  beginTrackedWriteBatch?: () => unknown;
  consumeTrackedWriteBatch?: (token: unknown) => {
    outcomes: Array<{
      sequence: number;
      outcome: "pending" | "succeeded" | "failed" | "skipped";
    }>;
  } | undefined;
  resolveRuntimeId?: (value: string | undefined) => string | undefined;
  // JsonlHubStore: fold in peer processes' appends since our cursor (the polling-loop
  // refresh; pure reads never catch up on their own).
  syncFromDisk?: () => void;
  lastHydrationDegrade?: {
    facets?: readonly string[];
    reason?: string;
    windowSaturated?: readonly string[];
  };
};

export let runtimeStoreExtras = undefined as unknown as RuntimeStoreExtras;
let initializedRuntimeRoot: string | undefined;

/** Construct the process-wide runtime exactly once, against the authoritative root. */
export function initializeRuntimeStoreForRoot(
  root: string,
  initialization?: RuntimeStoreInitialization,
  options: { repositoryAuthority?: boolean } = {}
): HubStore {
  const authoritativeRoot = resolve(root);
  if (options.repositoryAuthority !== false) applyRepositoryStoreAuthority(authoritativeRoot, process.env, resolveAuthHomeDir(process.argv));
  if (initializedRuntimeRoot !== undefined) {
    if (initializedRuntimeRoot !== authoritativeRoot) {
      throw new Error(`Runtime store already initialized for ${initializedRuntimeRoot}; refusing to reopen it for ${authoritativeRoot}.`);
    }
    return runtimeStore;
  }

  // A cold hook process opts into the local-first mirror BEFORE construction.
  // SessionStart may also use B's warm mirror instead of blocking on Supabase.
  const cliArgv = process.argv.slice(2);
  capSessionStartSupabaseTimeout(cliArgv);
  let warmSessionStartMirror: { file: MirrorSnapshotFile } | undefined;
  if (process.env.SERAI_STORE_MODE === undefined) {
    // The slim hook loader already parsed snapshot.json to decide that its cold lifecycle
    // hook needs this durable fallback. Reuse that decision rather than repeating the parse;
    // direct/full-runtime callers still resolve locally exactly as before.
    const hookStoreMode = initialization
      ? initialization.hookStoreMode
      : resolveHookStoreMode(process.argv, authoritativeRoot);
    if (hookStoreMode === "mirror") {
      process.env.SERAI_STORE_MODE = "mirror";
    } else {
      warmSessionStartMirror = sessionStartWarmMirror(cliArgv, authoritativeRoot);
      if (warmSessionStartMirror) process.env.SERAI_STORE_MODE = "mirror";
    }
  }

  const mirrorSnapshot = mirrorSnapshotOptionsFromProjectBinding(authoritativeRoot);
  const store = createRuntimeStore(runtimeSeed, {
    mirrorDir: resolveSeraiCacheDir(authoritativeRoot),
    // Same directory and expected scope the warm check used (both derive from this root), so the
    // store adopts that parse instead of reading the file again.
    mirrorSnapshot: warmSessionStartMirror && mirrorSnapshot
      ? { ...mirrorSnapshot, preloaded: warmSessionStartMirror.file }
      : mirrorSnapshot
  });
  liveRuntimeStore = store;
  selectedRuntimeStore = store;
  selectedAuthStore = store;
  selectedAuthoritativeReadStore = mirrorSystemOfRecordStore(store);
  runtimeStoreExtras = runtimeStoreProxy as RuntimeStoreExtras;
  initializedRuntimeRoot = authoritativeRoot;
  return runtimeStoreProxy;
}

export function initializePlainCommandRuntimeStore(root: string): HubStore {
  // #330: a plain verb in a bound repo uses the surface's recorded local store under the hook's
  // rule. Select it after parsing the invocation root and before constructing any store.
  // A failure to read the binding or the record selects nothing, as before.
  try {
    applyPlainVerbScopedLocalStore({ env: process.env, argv: process.argv, cwd: root, homeDir: resolveAuthHomeDir(process.argv) });
  } catch {
    // No recorded store: the verb reports its own scope problem.
  }
  applyFreshConnectStoreDefault(process.env, process.argv[2], resolveAuthHomeDir(process.argv));
  return initializeRuntimeStoreForRoot(root, pendingRuntimeStoreInitialization());
}

if (!cliRuntimeEntry.command && !isFullHarnessRuntimeCommand(process.argv)) {
  // Importing the library is not a filesystem command invocation. Never let the
  // repository hosting a consumer choose that consumer's store implicitly.
  initializeRuntimeStoreForRoot(process.cwd(), pendingRuntimeStoreInitialization(), { repositoryAuthority: false });
}

export async function getRuntimeContext(input: Parameters<typeof runtimeStore.getContext>[0]) {
  return runtimeStore.getContextAsync ? await runtimeStore.getContextAsync(input) : runtimeStore.getContext(input);
}

export async function getRuntimeContextFromSnapshot(input: Parameters<typeof runtimeStore.getContext>[0], options?: { shouldPersist?: () => boolean; signal?: AbortSignal }) {
  return runtimeStoreExtras.getContextFromSnapshotAsync
    ? await runtimeStoreExtras.getContextFromSnapshotAsync(input, options)
    : runtimeStore.getContext(input);
}

type HydrationTimingSnapshot = {
  hydrationMs: number;
  degradedFacets: string[];
};

let hydrationTiming: HydrationTimingSnapshot = { hydrationMs: 0, degradedFacets: [] };

export function resetHydrationTiming(): void {
  hydrationTiming = { hydrationMs: 0, degradedFacets: [] };
}

export function currentHydrationTiming(): HydrationTimingSnapshot {
  return {
    hydrationMs: hydrationTiming.hydrationMs,
    degradedFacets: [...hydrationTiming.degradedFacets]
  };
}

/**
 * Per-tick refresh for blocking poll loops (`task ask --wait`, `task watch`): Supabase
 * re-reads the execution facet; JSONL folds in peer-process appends via syncFromDisk.
 * An in-memory store has no cross-process channel — the loop still re-reads its own
 * snapshot, so same-process writes (tests, MCP in-proc callers) are observed.
 *
 * Transient facet failures DEGRADE instead of throwing: the poll loop is the retry (a
 * degraded tick serves last-known-good rows; the next tick catches up), and nothing is
 * hard-required because a partial refresh never wipes unrefreshed facets. Without this
 * contract every tick re-read run_events with hard-fail semantics, and one TimeoutError
 * under fleet load killed the long-lived watch exactly when it was most needed
 * (2026-07-10 fleet-load burst). Scope-resolve/flush failures still throw — the watch
 * loop's tick-skip cap owns those.
 */
export const POLL_REFRESH_HYDRATION_OPTIONS: {
  sections: HubStoreHydrationFacetName[];
  degradeOnError: true;
  quietDegrade: true;
} = {
  sections: ["execution"],
  degradeOnError: true,
  quietDegrade: true
};

export async function refreshRuntimeStoreForPoll(
  input: { workspaceId?: string; projectId?: string },
  // SP-8-b: a caller whose tick authority is a keyed point read may narrow the facets this
  // refresh still has to fetch (a single-task watch keeps only the run-event window). The
  // degrade contract above is not negotiable and is never overridden. Snapshot-file backends
  // ignore sections entirely — for them this call is `syncFromDisk`.
  options: { sections?: HubStoreHydrationFacetName[] } = {}
) {
  if (runtimeStoreExtras.refresh) {
    await runtimeStoreExtras.refresh(
      input,
      options.sections && options.sections.length > 0
        ? { ...POLL_REFRESH_HYDRATION_OPTIONS, sections: [...options.sections] }
        : POLL_REFRESH_HYDRATION_OPTIONS
    );
    return;
  }
  runtimeStoreExtras.syncFromDisk?.();
}

// `sections` scopes the refresh to the named store facets (same contract as the
// web DAOs' loadRuntimeStore). Partial refresh is non-destructive: unselected
// facets keep whatever rows they already hold (empty in a fresh CLI process), so
// callers must only read the facets they asked for — anything else is at best
// stale, never wiped. Omitting sections keeps the full-workspace refresh.
export async function hydrateRuntimeStore(
  input: { workspaceId?: string; projectId?: string },
  options?: {
    sections?: HubStoreHydrationFacetName[];
    degradeOnError?: boolean;
    requiredSections?: HubStoreHydrationFacetName[];
    transientRetry?: TransientHydrationRetryOptions;
    hydrationBudgetMs?: number;
    quietDegrade?: boolean;
    skipSessionWindow?: boolean;
    signal?: AbortSignal;
    contextReadRequirements?: ContextReadRequirements;
    forceFresh?: boolean;
  }
) {
  const startedAt = Date.now();
  const span = currentLatencyTracer()?.startSpan({
    unitKind: "store",
    unitName: "store.hydrate",
    metadata: { sections: options?.sections ?? "all", hasProject: Boolean(input.projectId) }
  });
  try {
    if (options?.contextReadRequirements) assertContextReadHydrationPlan(options.contextReadRequirements, options);
    if (runtimeStoreExtras.refresh) {
      await retryTransientHydration(
        ({ remainingBudgetMs }) => runtimeStoreExtras.refresh!(input, {
          ...options,
          ...(remainingBudgetMs === undefined ? {} : { hydrationBudgetMs: remainingBudgetMs })
        }),
        // Supabase facet reads already own a bounded retry. Do not replay the entire diet.
        runtimeStore.capabilities.backendKind === "supabase" && options?.transientRetry
          ? { ...options.transientRetry, retries: 0 }
          : options?.transientRetry
      );
    } else if (options?.forceFresh) {
      // Local primaries keep a resident projection; fresh context reads must fold peer
      // commits in before validating authority or handing that projection to a compiler.
      runtimeStoreExtras.syncFromDisk?.();
    }
    if (options?.contextReadRequirements) {
      enforceContextReadRequirements(runtimeStore.snapshot(), options.contextReadRequirements,
        runtimeStore.capabilities.backendKind, input);
    }
    const degraded = runtimeStoreExtras.lastHydrationDegrade?.facets ?? [];
    if (degraded.length) {
      hydrationTiming.degradedFacets = [...new Set([...hydrationTiming.degradedFacets, ...degraded])];
    }
  } catch (error) {
    span?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    hydrationTiming.hydrationMs += Date.now() - startedAt;
    span?.end();
  }
}

export async function flushRuntimeStore() {
  const span = currentLatencyTracer()?.startSpan({
    unitKind: "store",
    unitName: "store.flush"
  });
  try {
    if (runtimeStoreExtras.flush) await runtimeStoreExtras.flush();
  } catch (error) {
    span?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    span?.end();
  }
}

export function beginRuntimeTrackedWriteBatch(): unknown {
  return runtimeStoreExtras.beginTrackedWriteBatch?.();
}

export function consumeRuntimeTrackedWriteBatch(token: unknown) {
  if (token === undefined) return undefined;
  return runtimeStoreExtras.consumeTrackedWriteBatch?.(token);
}

export function persistSkillForgeEvaluation(result: SkillForgeEvaluation): SkillForgeEvaluation {
  return persistSkillForgeEvaluationOnHostStore(runtimeStore, result);
}

export function connectSourceId(input: { workspaceId: string; projectId?: string; rootUri: string; alias: string }): string {
  return `ctx_connect_${sha256(`${input.workspaceId}:${input.projectId ?? "global"}:${input.rootUri}:${input.alias}`).slice(0, 16)}`;
}

/** One row of `hub connect`'s per-surface verification. */
export interface ConnectSurfaceVerification {
  surface: string;
  actorId: string;
  actorFound: boolean;
  contextSnapshotId?: string;
  contextSources: number;
  memoryProvider?: string;
  operator?: string;
  hookDecision: "awaiting-session-start" | "awaiting-claim";
}

/**
 * Compile the connect-time verification context for one surface.
 *
 * A fresh hosted enrollment is unclaimed: its agent has no workspace role until the owner
 * completes the claim, so the context bundle refuses it with
 * `CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE`. That refusal is expected and must not abort connect
 * after the token and binding are already on disk, or the claim instructions never print. It is
 * reported as `awaiting-claim`.
 *
 * Only that exact refusal, and only while the enrollment is unclaimed, is absorbed. Anything
 * else (a missing workspace or project, a hydration fault, a claimed agent that lost its role, a
 * bug in the bundle) is rethrown, because relabelling it as a pending claim would hide it behind
 * an exit code of 0. Nothing is granted here: the refusal stands, the agent still reads no
 * context, and this value is advice for the operator.
 */
export function verifyConnectSurfaceContext(input: {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  actorFound: boolean;
  surface: AgentSurface;
  enrollmentClaimed: boolean;
  store?: Pick<HubStore, "getContext">;
}): ConnectSurfaceVerification {
  const base = { surface: input.surface, actorId: input.actorId, actorFound: input.actorFound };
  try {
    const context = (input.store ?? runtimeStore).getContext({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      task: CONNECT_VERIFICATION_TASK
    });
    return {
      ...base,
      contextSnapshotId: context.contextSnapshotId,
      contextSources: context.contextSources.length,
      memoryProvider: context.memoryProvider.provider,
      operator: context.operator.profile?.preferredName,
      hookDecision: "awaiting-session-start"
    };
  } catch (error) {
    const awaitingClaim = !input.enrollmentClaimed
      && error instanceof Error
      && error.message === CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE;
    if (!awaitingClaim) throw error;
    return { ...base, contextSources: 0, hookDecision: "awaiting-claim" };
  }
}

export function registerConnectContextSource(input: {
  source: import("./onboard.js").ConnectContextSource;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  store?: Pick<HubStore, "snapshot" | "appendContextSource" | "appendReceipt">;
}): { source?: ContextSource; receipt?: ReturnType<typeof createReceipt>; skipped?: boolean; reason?: string } {
  if (input.source.status !== "detected") {
    return { skipped: true, reason: "source path was not detected" };
  }
  const store = input.store ?? runtimeStore;
  // Two ways a source is already registered:
  //  - same root and alias, visible from this scope (the original rule);
  //  - same NAME in the scope the new row would occupy. That arm mirrors the two unique
  //    indexes exactly: (project_id, name) where scope = 'project', and (workspace_id, name)
  //    where scope = 'global'. It must not be wider: a global source that merely shares the
  //    name does not collide with a project source, and skipping would leave the project
  //    without its own source.
  const sameScopeName = (source: ContextSource): boolean =>
    source.name === input.source.name &&
    (input.projectId
      ? source.scope === "project" && source.projectId === input.projectId
      : source.scope === "global");
  const existing = store.snapshot().contextSources.find(
    (source) =>
      source.workspaceId === input.workspaceId &&
      (sameScopeName(source) ||
        (source.rootUri === input.source.rootUri &&
          source.alias === input.source.alias &&
          (!input.projectId || source.scope === "global" || source.projectId === input.projectId)))
  );
  if (existing) {
    return { source: existing, skipped: true, reason: "already registered" };
  }

  const source: ContextSource = {
    id: connectSourceId({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      rootUri: input.source.rootUri,
      alias: input.source.alias
    }),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    type: input.source.type,
    name: input.source.name,
    rootUri: input.source.rootUri,
    alias: input.source.alias,
    includeGlobs: input.source.includeGlobs,
    excludeGlobs: input.source.excludeGlobs,
    indexStrategy: input.source.indexStrategy,
    enabled: true,
    metadata: {
      connectedBy: "hub connect",
      kind: input.source.kind,
      secretHandling: "redact on ingest; store credential references only"
    }
  };
  store.appendContextSource(source);
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_connect_context_source",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(source),
    input: {
      name: source.name,
      rootUri: source.rootUri,
      alias: source.alias,
      kind: input.source.kind
    }
  }));

  return { source, receipt };
}
