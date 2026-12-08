import { cache } from "react";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { getDbClient, type DbClient } from "./db";
import { deriveAvatarSeed } from "./avatar-seed";

// Request-scoped web context (optimization-readiness finding #13).
//
// A single hub render previously paid for the same verified-session lookup several times:
// the scope resolver, the actor-auth wall, and the workspace/project DAOs each built their
// own Supabase SSR client and issued their own GoTrue `auth.getUser()` round-trip. getDbClient()
// has no singleton by design (cookies are per-request), so every consumer re-did the work.
//
// Two primitives remove the duplication:
//   * getRequestDbClient — one DbClient per server request (React cache(), memoized per render).
//   * getVerifiedUserId — verify a client's session owner at most once PER CLIENT. Keyed on the
//     client instance via a WeakMap, so the common case (one `db` threaded into both
//     requireWebScope and authorizeWebViewer) collapses two getUser() calls into one, and a
//     test that injects a fake client still resolves against that fake. When consumers also
//     share the request client (getRequestDbClient), the dedup extends across the whole request.

export const getRequestDbClient = cache((): Promise<DbClient> => getDbClient());

export type VerifiedUserIdentity = {
  id: string;
  email: string;
  seed: string;
};

// Memoize the verification promise on the client object itself. A WeakMap keeps it observable
// in plain unit tests (React cache() only memoizes inside a render) and lets the client — and
// its cached result — be collected once the request ends. A failed verification is evicted so a
// later retry on the same client can re-resolve rather than being pinned to a transient error.
const verifiedUserByClient = new WeakMap<SupabaseClient, Promise<User | null>>();

export function getVerifiedUser(client: SupabaseClient): Promise<User | null> {
  const cached = verifiedUserByClient.get(client);
  if (cached) return cached;
  const pending = (async () => {
    const auth = await client.auth.getUser();
    if (auth.error || !auth.data.user) return null;
    return auth.data.user;
  })();
  pending.catch(() => verifiedUserByClient.delete(client));
  verifiedUserByClient.set(client, pending);
  return pending;
}

export async function getVerifiedUserId(client: SupabaseClient): Promise<string | null> {
  const user = await getVerifiedUser(client);
  return user?.id ?? null;
}

export async function getVerifiedUserIdentity(client: SupabaseClient): Promise<VerifiedUserIdentity | null> {
  const user = await getVerifiedUser(client);
  if (!user?.email) return null;
  const seed = deriveAvatarSeed(user.id, user.user_metadata?.avatar_seed);
  return { id: user.id, email: user.email, seed };
}

// Claims-grade identity for COSMETIC consumers only (account-menu email/avatar, layout cache
// key). getClaims() verifies the JWT locally (WebCrypto + process-cached JWKS, same primitive
// the middleware gate uses) instead of paying a GoTrue /user round-trip — on every hard load
// of the hub layout that hop sat serially in front of the render. Authorization is unaffected:
// every data read still verifies the viewer at the DAO wall via getVerifiedUserId /
// authorizeWebViewer, so nothing security-bearing may switch to this. JWT-lifetime staleness
// (e.g. an email changed mid-session) is acceptable for display.
export async function getClaimsUserIdentity(client: SupabaseClient): Promise<VerifiedUserIdentity | null> {
  const { data, error } = await client.auth.getClaims();
  const claims = data?.claims;
  if (error || !claims?.sub) return null;
  const email = typeof claims.email === "string" && claims.email.length > 0 ? claims.email : null;
  if (!email) return null;
  const seed = deriveAvatarSeed(claims.sub, claims.user_metadata?.avatar_seed);
  return { id: claims.sub, email, seed };
}
