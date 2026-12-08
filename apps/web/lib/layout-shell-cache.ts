import { scopeCacheTtlMs } from "@serai/core";

// Short-TTL cross-request memo for the hub layout's shell data (workspace + project pickers).
//
// The hub layout re-runs on every HARD load / refresh / workspace switch and blocks first paint
// on its workspace + project queries. Those lists change rarely, so consecutive renders within a
// short window can share one result. The cache is deliberately narrow:
//   * used ONLY by app/app/layout.tsx — page DAOs never read it;
//   * keyed by the VERIFIED user id plus the raw scope cookies, so one user's RLS view can never
//     serve another's, and a workspace/project switch (new cookie) is always a fresh key;
//   * TTL shared with the core store's scope cache (SERAI_SCOPE_CACHE_TTL_MS, default 30s, 0
//     disables) — one knob for "how stale may scope-shaped data be";
//   * busted explicitly by the workspace/project create/rename DAOs, so the common "I just made
//     a workspace, where is it" path never waits out the TTL. (Single-container deploy: an
//     in-process Map IS the global cache.)
//
// The pending promise is stored so concurrent renders during a cold start share one flight; a
// loader that reports its result as non-cacheable (demo mode, query error) is evicted instead of
// pinning an empty shell for the TTL window.

export type LayoutShellEntry<T> = { promise: Promise<{ value: T; cacheable: boolean }>; expiresAt: number };

const shellCache = new Map<string, LayoutShellEntry<unknown>>();
const MAX_ENTRIES = 500;

// The scope cookies are raw request input, so a part may contain the delimiter. Escaping the
// delimiter and the escape character keeps the three parts unambiguous; every other character is
// left as it is, so ordinary ids produce the key they always did. Deliberately not
// `encodeURIComponent`, which throws on a lone surrogate and would turn a malformed cookie into a
// failed layout render.
function escapeKeyPart(part: string): string {
  return part.replace(/[%|]/g, (character) => (character === "%" ? "%25" : "%7C"));
}

export function layoutShellCacheKey(userId: string, workspaceCookie: string | null, projectCookie: string | null): string {
  return `${escapeKeyPart(userId)}|${escapeKeyPart(workspaceCookie ?? "")}|${escapeKeyPart(projectCookie ?? "")}`;
}

export async function getLayoutShellData<T>(
  key: string,
  loader: () => Promise<{ value: T; cacheable: boolean }>
): Promise<T> {
  const ttlMs = scopeCacheTtlMs();
  if (ttlMs <= 0) {
    return (await loader()).value;
  }
  const now = Date.now();
  const cached = shellCache.get(key) as LayoutShellEntry<T> | undefined;
  if (cached && cached.expiresAt > now) {
    // LRU touch: Map iteration order is insertion order, so keep the coldest entry at the head.
    shellCache.delete(key);
    shellCache.set(key, cached);
    return (await cached.promise).value;
  }
  if (shellCache.size >= MAX_ENTRIES) {
    for (const [entryKey, entry] of shellCache) {
      if (entry.expiresAt <= now) shellCache.delete(entryKey);
    }
    while (shellCache.size >= MAX_ENTRIES) {
      const oldest = shellCache.keys().next();
      if (oldest.done) break;
      shellCache.delete(oldest.value);
    }
  }
  const promise = loader().then(
    (result) => {
      if (!result.cacheable) shellCache.delete(key);
      return result;
    },
    (error) => {
      shellCache.delete(key);
      throw error;
    }
  );
  shellCache.set(key, { promise, expiresAt: now + ttlMs });
  return (await promise).value;
}

// Wholesale invalidation on any workspace/project mutation. The cache holds at most a few
// renders' worth of rows; correctness beats picking through keys.
export function invalidateLayoutShellCache(): void {
  shellCache.clear();
}

export function layoutShellCacheSizeForTests(): number {
  return shellCache.size;
}
