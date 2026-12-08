import type { HubDataset, HubStoreHydrationFacetName } from "@serai/core";
import type { AuthorizedWebActor } from "./actor-auth";
import { authorizeWebViewer, withWebMutationAuth } from "./actor-auth";
import type { DbClient } from "./db";
import { getRequestDbClient } from "./request-context";
import { flushRuntimeStore, loadRuntimeStore } from "./runtime-store";
import { requireWebScope, type ResolvedWebScope, type ScopeInput } from "./scope-resolver";

// R05 — make the web auth wall a typed effect so "forgot the wall" is unrepresentable.
//
// The runtime store may be backed by the Supabase service-role key, which BYPASSES RLS
// (see actor-auth.ts: "THE web authorization wall"). Today every store-backed web DAO
// hand-threads the same recipe: getRequestDbClient -> requireWebScope -> loadRuntimeStore ->
// authorizeWebViewer/withWebMutationAuth -> mutate -> flushRuntimeStore. Any new DAO that
// forgets a step (most dangerously the auth wall, or the write-capability gate, or the flush)
// reads/writes real tenant data with no RLS to catch it.
//
// This module turns that recipe into a capability. A handler does not get a store directly;
// it gets it from withWebRead / withWebWrite, which run the wall FIRST and only then hand the
// callback a context carrying an unforgeable read/write brand. The brand is produced solely
// inside this module after authorizeWebViewer succeeds, so a context value cannot be fabricated
// by a plain object literal — "I have a WebWriteContext" structurally implies "the write wall ran".

// Unforgeable capability brands. The symbols are module-private, so the only place a value of
// these types can be minted is buildWebContext below (after the auth wall runs). External code
// can reference the *types* (to require a capability) but cannot construct the *value*.
declare const webReadBrand: unique symbol;
declare const webWriteBrand: unique symbol;

export type WebReadCapability = { readonly [webReadBrand]: true };
export type WebWriteCapability = WebReadCapability & { readonly [webWriteBrand]: true };

type LoadedStore = Awaited<ReturnType<typeof loadRuntimeStore>>;

export type WebEffectOptions = {
  sections?: HubStoreHydrationFacetName[];
};

export type WebReadContext = {
  readonly capability: WebReadCapability;
  readonly db: DbClient;
  readonly scope: ResolvedWebScope;
  readonly store: LoadedStore;
  readonly dataset: HubDataset;
  readonly auth: AuthorizedWebActor;
};

export type WebWriteContext = Omit<WebReadContext, "capability"> & {
  readonly capability: WebWriteCapability;
  flush(): Promise<void>;
};

// Seams for testing only. Production callers pass nothing and get the real request-scoped
// primitives. Tests inject a fake db + a pre-built store so the REAL auth wall, the REAL viewer
// resolvers, and the REAL demo dataset are exercised end-to-end without a database.
export type WebEffectDeps = {
  getDb?: () => Promise<DbClient>;
  loadStore?: (scope: ResolvedWebScope, options?: WebEffectOptions) => Promise<LoadedStore>;
  requireScope?: (db: DbClient, input: ScopeInput) => Promise<ResolvedWebScope>;
};

// DELIBERATELY loadRuntimeStore, not loadRuntimeStoreSnapshot: this loader backs BOTH withWebRead
// and withWebWrite through buildWebContext, and the write path flushes the store exactly once
// (withWebWrite → ctx.flush). A shared snapshot instance cannot receive a flush. withWebRead
// currently has no consumers, so there is no read-only path to split out; if a proven-read-only
// withWebRead consumer is ever added, split a snapshot-backed read loader (mirror dao/graph.ts)
// rather than sharing this one — a withWebRead callback that calls a mutating read (e.g. the
// document appendRetrievalReceipt reads) would race on a shared store.
const defaultLoadStore = (scope: ResolvedWebScope, options?: WebEffectOptions): Promise<LoadedStore> =>
  loadRuntimeStore({ workspaceId: scope.workspaceId, projectId: scope.projectId }, options);

async function buildWebContext(
  input: ScopeInput & { actorId?: string },
  options: WebEffectOptions | undefined,
  mode: "read",
  deps?: WebEffectDeps
): Promise<WebReadContext>;
async function buildWebContext(
  input: ScopeInput & { actorId?: string },
  options: WebEffectOptions | undefined,
  mode: "write",
  deps?: WebEffectDeps
): Promise<WebWriteContext>;
async function buildWebContext(
  input: ScopeInput & { actorId?: string },
  options: WebEffectOptions | undefined,
  mode: "read" | "write",
  deps: WebEffectDeps = {}
): Promise<WebReadContext | WebWriteContext> {
  const getDb = deps.getDb ?? getRequestDbClient;
  const requireScope = deps.requireScope ?? requireWebScope;
  const loadStore = deps.loadStore ?? defaultLoadStore;

  const db = await getDb();
  const scope = await requireScope(db, input);
  const store = await loadStore(scope, options);
  const dataset = store.snapshot();

  // THE wall. authorizeWebViewer throws WebAuthError(401/403) on an unauthenticated /
  // unauthorized request; withWebMutationAuth additionally forces the write-capability gate.
  // No branded context exists until one of these returns.
  const auth =
    mode === "write"
      ? await withWebMutationAuth(db, dataset, {
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          requestedActorId: input.actorId
        })
      : await authorizeWebViewer(db, dataset, {
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          requestedActorId: input.actorId
        });

  // The brands are type-only phantom symbols (declare const above): the runtime carries a plain
  // marker object cast to the branded type. The cast lives ONLY here, after the wall has run, so
  // outside this module a context value cannot be minted without producing the same cast — which
  // an external object literal cannot do (the brand symbols are not exported).
  if (mode === "write") {
    return {
      capability: { authorized: true } as unknown as WebWriteCapability,
      db,
      scope,
      store,
      dataset,
      auth,
      flush: () => flushRuntimeStore(store)
    } satisfies WebWriteContext;
  }

  return {
    capability: { authorized: true } as unknown as WebReadCapability,
    db,
    scope,
    store,
    dataset,
    auth
  } satisfies WebReadContext;
}

/**
 * Run a store-backed READ behind the web auth wall. The callback receives a WebReadContext
 * (no `flush`, read brand only) ONLY after authorizeWebViewer has verified the session owner
 * and workspace membership. Throws WebAuthError(401/403) before the callback runs otherwise.
 */
export async function withWebRead<T>(
  input: ScopeInput & { actorId?: string },
  options: WebEffectOptions,
  fn: (ctx: WebReadContext) => Promise<T> | T,
  deps?: WebEffectDeps
): Promise<T> {
  const ctx = await buildWebContext(input, options, "read", deps);
  return fn(ctx);
}

/**
 * Run a store-backed WRITE behind the web auth wall. The callback receives a WebWriteContext
 * (write brand + `flush`) ONLY after withWebMutationAuth has verified the session owner,
 * workspace membership, AND a write-capable seat. On a successful callback the runtime store is
 * flushed exactly once; if the wall rejects or the callback throws, NO flush happens.
 */
export async function withWebWrite<T>(
  input: ScopeInput & { actorId?: string },
  options: WebEffectOptions,
  fn: (ctx: WebWriteContext) => Promise<T> | T,
  deps?: WebEffectDeps
): Promise<T> {
  const ctx = await buildWebContext(input, options, "write", deps);
  const result = await fn(ctx);
  await ctx.flush();
  return result;
}
