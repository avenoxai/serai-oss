import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createDemoDataset } from "@serai/core";
import { getClaimsUserIdentity, getVerifiedUserId, getVerifiedUserIdentity } from "../lib/request-context";
import { authorizeWebViewer } from "../lib/actor-auth";
import { resolveSupabaseScope } from "../lib/scope-resolver";
import type { DbClient } from "../lib/db";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type StubUser = { id: string; email?: string | null; user_metadata?: Record<string, unknown> };
type GetUserImpl = () => Promise<{ data: { user: StubUser | null }; error: { message: string } | null }>;
const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function clientWithGetUser(impl: GetUserImpl) {
  const getUser = vi.fn(impl);
  const client = { auth: { getUser } } as unknown as SupabaseClient;
  return { client, getUser };
}

const authedUser = (id: string): GetUserImpl => async () => ({ data: { user: { id } }, error: null });

describe("getVerifiedUserId (request-scoped verification dedup, finding #13)", () => {
  it("verifies a client's session owner exactly once across repeated calls", async () => {
    const { client, getUser } = clientWithGetUser(authedUser("user_avenox"));

    const concurrent = await Promise.all([
      getVerifiedUserId(client),
      getVerifiedUserId(client),
      getVerifiedUserId(client)
    ]);
    expect(concurrent).toEqual(["user_avenox", "user_avenox", "user_avenox"]);
    // The point of #13: one GoTrue round-trip per request, not one per consumer.
    expect(getUser).toHaveBeenCalledTimes(1);

    // A later sequential call on the same client still reuses the cached verification.
    expect(await getVerifiedUserId(client)).toBe("user_avenox");
    expect(getUser).toHaveBeenCalledTimes(1);
  });

  it("verifies distinct client instances independently", async () => {
    const first = clientWithGetUser(authedUser("user_a"));
    const second = clientWithGetUser(authedUser("user_b"));

    expect(await getVerifiedUserId(first.client)).toBe("user_a");
    expect(await getVerifiedUserId(second.client)).toBe("user_b");
    expect(first.getUser).toHaveBeenCalledTimes(1);
    expect(second.getUser).toHaveBeenCalledTimes(1);
  });

  it("resolves null for a missing/invalid session and caches that within the request", async () => {
    const { client, getUser } = clientWithGetUser(async () => ({
      data: { user: null },
      error: { message: "no session" }
    }));

    expect(await getVerifiedUserId(client)).toBeNull();
    expect(await getVerifiedUserId(client)).toBeNull();
    expect(getUser).toHaveBeenCalledTimes(1);
  });

  it("evicts a thrown verification so the next call can retry", async () => {
    let calls = 0;
    const { client, getUser } = clientWithGetUser(async () => {
      calls += 1;
      if (calls === 1) throw new Error("GoTrue unavailable");
      return { data: { user: { id: "user_recovered" } }, error: null };
    });

    await expect(getVerifiedUserId(client)).rejects.toThrow(/GoTrue unavailable/);
    // The rejected verification was not pinned to the client; a retry re-issues getUser.
    expect(await getVerifiedUserId(client)).toBe("user_recovered");
    expect(getUser).toHaveBeenCalledTimes(2);
  });
});

describe("getVerifiedUserIdentity (server-seed identity primitive)", () => {
  const identityUser = (user: StubUser | null, error: { message: string } | null = null): GetUserImpl =>
    async () => ({ data: { user }, error });

  it("returns null when the verified user carries no email", async () => {
    const { client } = clientWithGetUser(identityUser({ id: "user_no_email" }));
    expect(await getVerifiedUserIdentity(client)).toBeNull();
  });

  it("returns null when the verified user's email is empty", async () => {
    const { client } = clientWithGetUser(identityUser({ id: "user_empty_email", email: "" }));
    expect(await getVerifiedUserIdentity(client)).toBeNull();
  });

  it("returns null when there is no verified session at all", async () => {
    const { client } = clientWithGetUser(identityUser(null, { message: "no session" }));
    expect(await getVerifiedUserIdentity(client)).toBeNull();
  });

  it("uses user_metadata.avatar_seed as the seed when it is a non-empty string", async () => {
    const { client } = clientWithGetUser(
      identityUser({ id: "user_seeded", email: "seed@serai.run", user_metadata: { avatar_seed: "northwind-seed" } })
    );
    expect(await getVerifiedUserIdentity(client)).toEqual({
      id: "user_seeded",
      email: "seed@serai.run",
      seed: "northwind-seed"
    });
  });

  it.each([
    ["missing avatar_seed", {} as Record<string, unknown>],
    ["empty-string avatar_seed", { avatar_seed: "" }],
    ["non-string avatar_seed", { avatar_seed: 42 }]
  ])("falls back to user.id as the seed when %s", async (_label, user_metadata) => {
    const { client } = clientWithGetUser(
      identityUser({ id: "user_fallback", email: "fallback@serai.run", user_metadata })
    );
    expect(await getVerifiedUserIdentity(client)).toEqual({
      id: "user_fallback",
      email: "fallback@serai.run",
      seed: "user_fallback"
    });
  });

  it("falls back to user.id when user_metadata is entirely absent", async () => {
    const { client } = clientWithGetUser(identityUser({ id: "user_bare", email: "bare@serai.run" }));
    expect(await getVerifiedUserIdentity(client)).toEqual({
      id: "user_bare",
      email: "bare@serai.run",
      seed: "user_bare"
    });
  });
});

describe("getClaimsUserIdentity (cosmetic identity without a GoTrue round-trip)", () => {
  type StubClaims = { sub?: string; email?: unknown; user_metadata?: Record<string, unknown> };
  function clientWithClaims(
    claims: StubClaims | null,
    error: { message: string } | null = null
  ) {
    const getClaims = vi.fn(async () => ({ data: claims ? { claims } : null, error }));
    const getUser = vi.fn(async () => ({ data: { user: null }, error: null }));
    const client = { auth: { getClaims, getUser } } as unknown as SupabaseClient;
    return { client, getClaims, getUser };
  }

  it("builds the identity from locally-verified claims without calling getUser", async () => {
    const { client, getClaims, getUser } = clientWithClaims({
      sub: "user_claims",
      email: "claims@serai.run",
      user_metadata: { avatar_seed: "northwind-seed" }
    });
    expect(await getClaimsUserIdentity(client)).toEqual({
      id: "user_claims",
      email: "claims@serai.run",
      seed: "northwind-seed"
    });
    expect(getClaims).toHaveBeenCalledTimes(1);
    // The whole point of the claims path: no GoTrue /user network hop.
    expect(getUser).not.toHaveBeenCalled();
  });

  it("falls back to sub as the avatar seed when user_metadata carries none", async () => {
    const { client } = clientWithClaims({ sub: "user_bare_claims", email: "bare@serai.run" });
    expect(await getClaimsUserIdentity(client)).toEqual({
      id: "user_bare_claims",
      email: "bare@serai.run",
      seed: "user_bare_claims"
    });
  });

  it.each([
    ["no session (null claims)", null, null],
    ["a getClaims error", { sub: "user_err", email: "err@serai.run" }, { message: "bad jwt" }],
    ["claims without sub", { email: "nosub@serai.run" }, null]
  ] as Array<[string, StubClaims | null, { message: string } | null]>)(
    "returns null on %s",
    async (_label, claims, error) => {
      const { client } = clientWithClaims(claims, error);
      expect(await getClaimsUserIdentity(client)).toBeNull();
    }
  );

  it.each([
    ["missing email", { sub: "user_no_email" }],
    ["empty email", { sub: "user_empty_email", email: "" }],
    ["non-string email", { sub: "user_weird_email", email: 42 }]
  ] as Array<[string, StubClaims]>)("returns null on %s", async (_label, claims) => {
    const { client } = clientWithClaims(claims);
    expect(await getClaimsUserIdentity(client)).toBeNull();
  });

  it("the hub layout resolves its cosmetic identity via claims, not a GoTrue round-trip", async () => {
    const layout = await readFile(resolve(appRoot, "app/app/layout.tsx"), "utf8");
    expect(layout).toContain("getClaimsUserIdentity");
    expect(layout).not.toContain("getVerifiedUserIdentity");
  });
});

// Minimal Supabase query stub for resolveSupabaseScope's workspace/member/project lookups.
class FakeQuery {
  private filters: Array<{ column: string; value: unknown }> = [];
  constructor(private readonly rows: Array<Record<string, unknown>>) {}
  select() {
    return this;
  }
  eq(column: string, value: unknown) {
    this.filters.push({ column, value });
    return this;
  }
  in() {
    return this;
  }
  order() {
    return this;
  }
  limit() {
    return this;
  }
  async maybeSingle() {
    return { data: this.match()[0] ?? null, error: null };
  }
  then<T1 = { data: Array<Record<string, unknown>>; error: null }, T2 = never>(
    onfulfilled?: ((value: { data: Array<Record<string, unknown>>; error: null }) => T1 | PromiseLike<T1>) | null,
    onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null
  ) {
    return Promise.resolve({ data: this.match(), error: null as null }).then(onfulfilled, onrejected);
  }
  private match() {
    return this.rows.filter((row) => this.filters.every((f) => row[f.column] === f.value));
  }
}

describe("request hub path shares one verified user lookup (finding #13)", () => {
  // Open-product precondition: this suite pins the request-scoped verification dedup, not the
  // pre-launch gate. The access flag fails safe to "closed" when unset, which would stop the
  // actor wall on the allowlist before the dedup claim could be observed.
  beforeEach(() => {
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("the scope resolver and the actor-auth wall verify the same client only once", async () => {
    // The demo dataset ships user_avenox as a member of ws_demo; the actor wall resolves the
    // viewer from that dataset, while the scope resolver reads the (faked) Supabase tables.
    const dataset = createDemoDataset();
    const ownerId = "user_avenox";
    const tables: Record<string, Array<Record<string, unknown>>> = {
      workspaces: [{ id: "ws_db", owner_id: ownerId, slug: "northwind", name: "Northwind", created_at: "2026-01-01T00:00:00.000Z" }],
      workspace_members: [{ workspace_id: "ws_db", user_id: ownerId, status: "active", created_at: "2026-01-01T00:00:00.000Z" }],
      projects: [{ id: "proj_db", workspace_id: "ws_db", owner_id: ownerId, slug: "serai", name: "Serai", created_at: "2026-01-01T00:00:00.000Z" }]
    };
    const getUser = vi.fn(authedUser(ownerId));
    const client = {
      auth: { getUser },
      from: (table: string) => new FakeQuery(tables[table] ?? [])
    } as unknown as SupabaseClient;
    const db: DbClient = { kind: "supabase", url: "https://example.supabase.co", client };

    // The canonical governed-DAO sequence: resolve scope, then authorize the actor — on one db.
    const scope = await resolveSupabaseScope(client, { workspaceId: "ws_demo" });
    expect(scope).not.toHaveProperty("error");
    const actor = await authorizeWebViewer(db, dataset, { workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(actor.source).toBe("session");
    expect(actor.ownerId).toBe(ownerId);

    // Both consumers shared the one verification round-trip rather than each hitting GoTrue.
    expect(getUser).toHaveBeenCalledTimes(1);
  });

  it("routes Documents and Graph DAOs through the request-scoped db client", async () => {
    const documentsDao = await readFile(resolve(appRoot, "lib/dao/documents.ts"), "utf8");
    const graphDao = await readFile(resolve(appRoot, "lib/dao/graph.ts"), "utf8");
    expect(documentsDao).toContain("getRequestDbClient");
    expect(documentsDao).not.toContain("getDbClient");
    expect(graphDao).toContain("getRequestDbClient");
    expect(graphDao).not.toContain("getDbClient");
  });
});
