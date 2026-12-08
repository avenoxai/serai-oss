import { applyRepositoryStoreAuthority } from "@serai/core/hook";
import {
  createEmptyDataset,
  InMemoryHubStore,
  JsonlHubStore,
  SqliteHubStore,
  loadMirrorSnapshot,
  malformedHubDatasetCollection,
  MirrorSnapshotStore,
  type HubDataset,
  type HubStore,
  type HubStoreHydrationFacetName,
  type MirrorSnapshotFile
} from "@serai/core/hook";
import { harnessEventByCommand } from "./harness-hook.js";
import { projectBindingFromCwd, resolveSeraiCacheDir } from "./agent-config.js";
import { mirrorHasGoverningHarnessProfile, mirrorHasRequiredHookKernel, resolveHookMirrorScope, resolveHookMirrorSurface, type HookMirrorScope } from "./hook-mirror-readiness.js";
import { hubCliBundleExternalRuntimeError, runningFromHubCliBundle } from "./bundle-info.js";
import {
  setPendingRuntimeStoreInitialization,
  type RuntimeStoreInitialization
} from "./hook-mirror-readiness.js";

/**
 * Hot hook store constructor. It deliberately does not import
 * `@serai/core`'s package barrel, `store/runtime.ts`, or `supabase-store.ts`.
 * `hook-start` still uses the full runtime store to seed the mirror; every
 * constant-fire hook uses this local-first store so startup cannot pay for the
 * Supabase client graph before it can make a decision.
 */

type DeploymentConcurrency = "single-process" | "local-multiprocess" | "multi-instance";

function sqliteCreateIfMissingFromEnv(): boolean {
  return typeof process !== "undefined" && process.env.SERAI_SQLITE_CREATE_IF_MISSING === "1";
}

export type RuntimeStoreExtras = HubStore & {
  refresh?: (
    input?: { workspaceId?: string; projectId?: string },
    options?: { sections?: HubStoreHydrationFacetName[]; hydrationBudgetMs?: number }
  ) => Promise<unknown>;
  flush?: () => Promise<void>;
  resolveRuntimeId?: (value: string | undefined) => string | undefined;
  syncFromDisk?: () => void;
};

export function isMirrorHookCommand(argv: readonly string[]): boolean {
  return argv.some(
    (token) => token !== "hook-start" && Object.prototype.hasOwnProperty.call(harnessEventByCommand, token)
  );
}

function resolveDeploymentConcurrency(store: HubStore, env: NodeJS.ProcessEnv = process.env): DeploymentConcurrency {
  const explicit = env.SERAI_DEPLOYMENT_CONCURRENCY?.trim();
  if (explicit) {
    if (explicit === "single-process" || explicit === "local-multiprocess" || explicit === "multi-instance") {
      return explicit;
    }
    throw new Error(
      `Invalid SERAI_DEPLOYMENT_CONCURRENCY=${explicit}; expected single-process, local-multiprocess, or multi-instance.`
    );
  }
  if (store.capabilities.approvalReservationAtomicity === "durable-global-linearizable") return "multi-instance";
  if (store.capabilities.approvalReservationAtomicity === "local-file-linearizable") return "local-multiprocess";
  return "single-process";
}

function assertApprovalReservationCapability(store: HubStore, mode: DeploymentConcurrency): void {
  const level = store.capabilities.approvalReservationAtomicity;
  if (mode === "multi-instance" && level !== "durable-global-linearizable") {
    throw new Error(
      `Serai ${mode} requires durable-global one-time approval reservation; ${store.capabilities.backendKind} provides ${level}.`
    );
  }
  if (mode === "local-multiprocess" && level === "process-local") {
    throw new Error(
      `Serai ${mode} requires file or durable CAS for one-time approvals; ${store.capabilities.backendKind} provides ${level}.`
    );
  }
}

function mirrorSnapshotOptionsFromProjectBinding(root: string, argv: readonly string[] = process.argv) {
  const expectedScope = resolveHookMirrorScope(argv, projectBindingFromCwd(root));
  return expectedScope ? { expectedScope } : undefined;
}

/**
 * One read of `snapshot.json` per hook process, tagged with the directory and scope it
 * was read under so the store can only ever adopt a file matching the one it would
 * otherwise have read itself.
 *
 * The boolean predicate this replaced threw the parsed dataset away, so the
 * `MirrorSnapshotStore` constructor immediately re-parsed the identical bytes — two
 * full parses of a file that is tens of MB on a dogfood machine, on every governed
 * tool call. `file` is kept even when the kernel check fails, because the store's own
 * load would have succeeded on exactly that file (a kernel-incomplete snapshot is
 * still a loadable one); only an absent, scope-mismatched or unreadable snapshot
 * leaves it undefined, and there the store's own load returns undefined too.
 */
interface HookMirrorProbe {
  mirrorDir: string;
  expectedScope: HookMirrorScope;
  /** Absent when the snapshot is missing, scope-mismatched, unreadable, or has a malformed collection. */
  file?: MirrorSnapshotFile;
  /** The loaded file also carries the identity/scope kernel and a governing profile. */
  kernelReady: boolean;
}

function probeProjectMirrorSnapshot(
  root: string,
  argv: readonly string[]
): HookMirrorProbe | undefined {
  const mirrorDir = resolveSeraiCacheDir(root);
  const expectedScope = resolveHookMirrorScope(argv, projectBindingFromCwd(root));
  if (!mirrorDir || !expectedScope) return undefined;
  const loaded = loadMirrorSnapshot(mirrorDir, { expectedScope });
  // The store refuses a snapshot whose collection is present but not an array and boots cold.
  // Reach that verdict here, before the mode is chosen: a kernel that reads as ready on such a
  // file would otherwise route a lifecycle hook to a mirror that then holds no rows at all.
  const file = loaded && malformedHubDatasetCollection(loaded.dataset) === undefined ? loaded : undefined;
  const kernelReady = Boolean(
    file
    && mirrorHasRequiredHookKernel(file.dataset, expectedScope, argv)
    && mirrorHasGoverningHarnessProfile(file.dataset, expectedScope, resolveHookMirrorSurface(argv))
  );
  return { mirrorDir, expectedScope, ...(file ? { file } : {}), kernelReady };
}

interface HookMirrorSelection {
  use: boolean;
  /** Present whenever a probe ran, so the store can adopt the parse it already paid for. */
  snapshot?: HookMirrorProbe;
}

/**
 * Hot-path twin of the full selector: a ready mirror serves every hook; a cold
 * mirror serves only the two blocking decision hooks so lifecycle completeness
 * is never inferred from an empty dataset.
 */
function selectHookMirror(argv: readonly string[], root: string): HookMirrorSelection {
  if (!isMirrorHookCommand(argv)) return { use: false };
  const probe = probeProjectMirrorSnapshot(root, argv);
  if (!probe) return { use: false };
  if (probe.kernelReady) return { use: true, snapshot: probe };
  const coldDecisionHook = argv.some((token) => token === "hook-pretool" || token === "hook-permission-request");
  return coldDecisionHook ? { use: true, snapshot: probe } : { use: false, snapshot: probe };
}

export function shouldAutoUseMirrorForHook(argv: readonly string[], root: string): boolean {
  return selectHookMirror(argv, root).use;
}

interface HookStoreModeSelection {
  mode: string | undefined;
  snapshot?: HookMirrorProbe;
}

/** Mode twin that also surfaces the snapshot the decision already parsed. */
function selectHookStoreMode(
  argv: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv = process.env
): HookStoreModeSelection {
  applyRepositoryStoreAuthority(root, env);
  if (env.SERAI_STORE_MODE !== undefined) return { mode: env.SERAI_STORE_MODE };
  const selection = selectHookMirror(argv, root);
  return selection.use ? { mode: "mirror", snapshot: selection.snapshot } : { mode: undefined };
}

/** Testable hot-path twin; `undefined` delegates to the full durable runtime. */
export function resolveHookStoreMode(
  argv: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  return selectHookStoreMode(argv, root, env).mode;
}

/** Fallback predicate over an ALREADY-resolved mode, so the caller never re-resolves. */
function fullRuntimeFallbackForMode(
  mode: string | undefined,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  root: string
): boolean {
  // `mirror` with no cache directory names a store that cannot exist here (unbound repository,
  // or the cache switched off), so it selects nothing and is treated exactly like an unset mode.
  // The demo and SERAI_STORE_PATH guards below still apply: a store the operator named by path
  // is never traded for the hosted one.
  const nothingSelected = mode === undefined || (mode === "mirror" && !resolveSeraiCacheDir(root));
  return (
    nothingSelected &&
    isMirrorHookCommand(argv) &&
    env.SERAI_RUNTIME_MODE !== "demo" &&
    !env.SERAI_STORE_PATH
  );
}

export function shouldUseFullRuntimeFallbackForHook(
  argv: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return fullRuntimeFallbackForMode(resolveHookStoreMode(argv, root, env), argv, env, root);
}

/**
 * Hand the probe's load to the store ONLY when it was performed against the same
 * directory under the same expected scope the store is about to use — otherwise the
 * store loads for itself. `null` carries the probe's negative result (absent,
 * scope-mismatched, or unreadable snapshot), which the store would reproduce exactly:
 * same file, same read options, same process.
 *
 * `MirrorSnapshotStore` re-validates the handed header on its own side, so this is the
 * caller's half of a belt-and-braces contract, not the only guard: keep it anyway, since
 * only this side knows which mirror dir and scope the probe actually ran against.
 */
function preloadedSnapshotFor(
  preloaded: HookMirrorProbe | undefined,
  mirrorDir: string,
  expectedScope: HookMirrorScope | undefined
): MirrorSnapshotFile | null | undefined {
  if (!preloaded || !expectedScope) return undefined;
  if (preloaded.mirrorDir !== mirrorDir) return undefined;
  if (preloaded.expectedScope.workspaceId !== expectedScope.workspaceId) return undefined;
  if ((preloaded.expectedScope.projectId ?? undefined) !== (expectedScope.projectId ?? undefined)) return undefined;
  return preloaded.file ?? null;
}

function createHookRuntimeStore(seed?: HubDataset, preloaded?: HookMirrorProbe): HubStore {
  const dataset = seed ?? createEmptyDataset();
  const storePath = process.env.SERAI_STORE_PATH;
  const demoMode = process.env.SERAI_RUNTIME_MODE === "demo";
  const productionMode = process.env.NODE_ENV === "production";
  const sqliteMode = process.env.SERAI_STORE_MODE === "sqlite";
  if (sqliteMode && !storePath) {
    throw new Error("SERAI_STORE_MODE=sqlite requires SERAI_STORE_PATH.");
  }
  const mirrorDir = resolveSeraiCacheDir();
  let store: HubStore;
  if (demoMode) {
    if (storePath) {
      store = sqliteMode
        ? new SqliteHubStore(dataset, storePath, { clone: false, createIfMissing: sqliteCreateIfMissingFromEnv() })
        : new JsonlHubStore(dataset, storePath, { clone: false });
      assertApprovalReservationCapability(store, resolveDeploymentConcurrency(store));
      return store;
    }
    if (productionMode) {
      throw new Error("Serai production demo runtime requires SERAI_STORE_PATH; in-memory production stores are not durable.");
    }
    store = new InMemoryHubStore(dataset, { clone: false });
    assertApprovalReservationCapability(store, resolveDeploymentConcurrency(store));
    return store;
  }
  if (process.env.SERAI_STORE_MODE === "mirror" && mirrorDir) {
    const mirrorOptions = mirrorSnapshotOptionsFromProjectBinding(process.cwd());
    // Hand the store the snapshot the mirror-readiness check already parsed. The
    // store takes ownership of it (clone:false, mutated in place), which is why
    // nothing below reads `preloaded` again.
    const preloadedFile = preloadedSnapshotFor(preloaded, mirrorDir, mirrorOptions?.expectedScope);
    store = new MirrorSnapshotStore(dataset, mirrorDir, {
      ...mirrorOptions,
      ...(preloadedFile !== undefined ? { preloaded: preloadedFile } : {}),
      clone: false
    });
    assertApprovalReservationCapability(store, resolveDeploymentConcurrency(store));
    return store;
  }
  if (sqliteMode && storePath) {
    store = new SqliteHubStore(dataset, storePath, { clone: false, createIfMissing: sqliteCreateIfMissingFromEnv() });
    assertApprovalReservationCapability(store, resolveDeploymentConcurrency(store));
    return store;
  }
  if (storePath) {
    store = new JsonlHubStore(dataset, storePath, { clone: false });
    assertApprovalReservationCapability(store, resolveDeploymentConcurrency(store));
    return store;
  }
  if (productionMode) {
    throw new Error("Serai production hook runtime requires a local mirror or SERAI_STORE_PATH; constant-fire hooks do not hydrate Supabase directly.");
  }
  store = new InMemoryHubStore(dataset, { clone: false });
  assertApprovalReservationCapability(store, resolveDeploymentConcurrency(store));
  return store;
}

async function loadDemoDataset(): Promise<HubDataset | undefined> {
  if (process.env.SERAI_RUNTIME_MODE !== "demo") return undefined;
  const moduleUrl = new URL(
    import.meta.url.includes("/dist/")
      ? "../../../packages/core/dist/fixtures.js"
      : "../../../packages/core/src/fixtures.ts",
    import.meta.url
  ).href;
  try {
    const module = await import(moduleUrl) as { demoDataset: HubDataset };
    return module.demoDataset;
  } catch (error) {
    if (runningFromHubCliBundle()) {
      throw hubCliBundleExternalRuntimeError("hook demo dataset", moduleUrl, error);
    }
    throw error;
  }
}

export async function createHookRuntimeStoreExtras(onModeSelected?: (mode: "mirror" | "network") => void): Promise<RuntimeStoreExtras> {
  const root = process.cwd();
  // ONE resolve per hook process: the selection carries both the mode and the
  // snapshot it parsed, so neither the fallback predicate below nor the store
  // constructor re-reads `snapshot.json`.
  const selection = selectHookStoreMode(process.argv, root);
  const selectedMode = selection.mode;
  if (process.env.SERAI_STORE_MODE === undefined && selectedMode === "mirror") {
    process.env.SERAI_STORE_MODE = "mirror";
  }

  // A ready mirror serves every bound constant-fire hook. On a cold cache, the
  // two blocking decision hooks stay network-free and use the harness's offline
  // fail-open/fail-closed classifier; lifecycle hooks retain the completeness
  // gate and may defer-load the durable runtime.
  const networkFallback = fullRuntimeFallbackForMode(selectedMode, process.argv, process.env, root);
  if (networkFallback) {
    // Reported before the deferred import: a deadline that fires while the durable runtime loads
    // or hydrates must already know this fire left the mirror.
    onModeSelected?.("network");
    const moduleName = "./" + "runtime-store.js";
    const initialization = { hookStoreMode: selectedMode };
    // runtime-store initializes while its module is evaluated, before import() resolves. Make
    // the slim selector's result visible during exactly that window so the full twin does not
    // parse the same cold snapshot again. The explicit call also covers an already-loaded module.
    setPendingRuntimeStoreInitialization(initialization);
    try {
      const runtimeModule = await import(moduleName) as {
        initializeRuntimeStoreForRoot(root: string, initialization?: RuntimeStoreInitialization): HubStore;
        runtimeStoreExtras: RuntimeStoreExtras;
      };
      runtimeModule.initializeRuntimeStoreForRoot(root, initialization);
      return runtimeModule.runtimeStoreExtras;
    } finally {
      setPendingRuntimeStoreInitialization(undefined);
    }
  }

  const store = createHookRuntimeStore(await loadDemoDataset(), selection.snapshot);
  // A recorded local store (JSONL, SQLite), the demo runtime and the in-memory store are neither
  // the mirror nor the network fallback: the overrun entry carries no store mode for them.
  if (store.capabilities.backendKind === "mirror") onModeSelected?.("mirror");
  return store as RuntimeStoreExtras;
}
