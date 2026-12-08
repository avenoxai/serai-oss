import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getStoreSnapshot,
  invalidateRuntimeStoreSnapshots,
  runtimeSnapshotCacheSizeForTests,
  runtimeSnapshotGeneration
} from "../lib/runtime-snapshot-cache";
import {
  flushRuntimeStore,
  loadRuntimeStore,
  runtimeSnapshotKey,
  runtimeSnapshotScopeToken
} from "../lib/runtime-store";

describe("flushRuntimeStore scope-targeted invalidation (W-36-8)", () => {
  beforeEach(() => invalidateRuntimeStoreSnapshots());
  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateRuntimeStoreSnapshots();
  });

  it("a write to workspace A leaves workspace B's snapshot intact", async () => {
    const loaderA = vi.fn(async () => ({ workspace: "alpha" }));
    const loaderB = vi.fn(async () => ({ workspace: "beta" }));
    await getStoreSnapshot("ws_alpha|proj_1|||__all__", loaderA);
    await getStoreSnapshot("ws_beta|proj_1|||__all__", loaderB);

    await flushRuntimeStore({}, { workspaceId: "ws_alpha" });

    await getStoreSnapshot("ws_beta|proj_1|||__all__", loaderB);
    expect(loaderB).toHaveBeenCalledTimes(1);
  });

  it("a write to workspace A does drop A's own snapshots", async () => {
    const loaderA = vi.fn(async () => ({ workspace: "alpha" }));
    await getStoreSnapshot("ws_alpha|proj_1|||__all__", loaderA);
    await getStoreSnapshot("ws_alpha|proj_2|||kernel", loaderA);

    await flushRuntimeStore({}, { workspaceId: "ws_alpha" });

    await getStoreSnapshot("ws_alpha|proj_1|||__all__", loaderA);
    await getStoreSnapshot("ws_alpha|proj_2|||kernel", loaderA);
    expect(loaderA).toHaveBeenCalledTimes(4);
  });

  it("a scoped write also drops workspace-agnostic snapshots (they can see every workspace)", async () => {
    const loader = vi.fn(async () => ({ workspace: "global" }));
    await getStoreSnapshot("||||__all__", loader);

    await flushRuntimeStore({}, { workspaceId: "ws_alpha" });

    await getStoreSnapshot("||||__all__", loader);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("a write whose workspace is unknown still invalidates wholesale", async () => {
    const loaderA = vi.fn(async () => ({ workspace: "alpha" }));
    const loaderB = vi.fn(async () => ({ workspace: "beta" }));
    await getStoreSnapshot("ws_alpha|proj_1|||__all__", loaderA);
    await getStoreSnapshot("ws_beta|proj_1|||__all__", loaderB);

    await flushRuntimeStore({});
    expect(runtimeSnapshotCacheSizeForTests()).toBe(0);

    await getStoreSnapshot("ws_alpha|proj_1|||__all__", loaderA);
    await getStoreSnapshot("ws_beta|proj_1|||__all__", loaderB);
    expect(loaderA).toHaveBeenCalledTimes(2);
    expect(loaderB).toHaveBeenCalledTimes(2);
  });

  it("a project-only write cannot be bounded, so it invalidates wholesale", async () => {
    const loaderB = vi.fn(async () => ({ workspace: "beta" }));
    await getStoreSnapshot("ws_beta|proj_1|||__all__", loaderB);

    await flushRuntimeStore({}, { projectId: "proj_9" });

    await getStoreSnapshot("ws_beta|proj_1|||__all__", loaderB);
    expect(loaderB).toHaveBeenCalledTimes(2);
  });

  it("awaits the store flush before invalidating", async () => {
    const order: string[] = [];
    const loader = vi.fn(async () => ({ workspace: "alpha" }));
    await getStoreSnapshot("ws_alpha|proj_1|||__all__", loader);

    const flush = vi.fn(async () => {
      order.push("flush");
      expect(runtimeSnapshotCacheSizeForTests()).toBe(1);
    });
    await flushRuntimeStore({ flush }, { workspaceId: "ws_alpha" });
    order.push("invalidate");

    expect(flush).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["flush", "invalidate"]);
    expect(runtimeSnapshotCacheSizeForTests()).toBe(0);
  });
});

describe("runtimeSnapshotKey (scope prefix + dependency generation)", () => {
  beforeEach(() => invalidateRuntimeStoreSnapshots());
  afterEach(() => invalidateRuntimeStoreSnapshots());

  it("puts the scope fields first so an invalidation can match on the workspace prefix", () => {
    const key = runtimeSnapshotKey(
      { workspaceId: "ws_alpha", projectId: "proj_1", runId: "run_7", sinceSequence: 12 },
      "kernel|operations"
    );
    const fields = key.split("|");
    expect(fields.slice(0, 4)).toEqual(["ws_alpha", "proj_1", "run_7", "12"]);
    expect(key.startsWith("ws_alpha|")).toBe(true);
    expect(key.endsWith(`|g${runtimeSnapshotGeneration("ws_alpha")}`)).toBe(true);
  });

  it("renders absent scope fields as empty strings (the workspace-agnostic bucket)", () => {
    const key = runtimeSnapshotKey({}, "__all__");
    expect(key.startsWith("||||__all__|g")).toBe(true);
    expect(runtimeSnapshotScopeToken(undefined)).toBe("");
  });

  it.each([
    ["different workspace", { workspaceId: "ws_beta" }],
    ["different project", { workspaceId: "ws_alpha", projectId: "proj_2" }],
    ["different run", { workspaceId: "ws_alpha", runId: "run_9" }],
    ["different sinceSequence", { workspaceId: "ws_alpha", sinceSequence: 5 }]
  ] as Array<[string, Parameters<typeof runtimeSnapshotKey>[0]]>)(
    "keys a %s independently",
    (_label, input) => {
      expect(runtimeSnapshotKey(input, "__all__")).not.toBe(
        runtimeSnapshotKey({ workspaceId: "ws_alpha" }, "__all__")
      );
    }
  );

  it("advances only the written scope's generation, so unrelated keys stay addressable", async () => {
    const alphaBefore = runtimeSnapshotKey({ workspaceId: "ws_alpha" }, "__all__");
    const betaBefore = runtimeSnapshotKey({ workspaceId: "ws_beta" }, "__all__");

    await flushRuntimeStore({}, { workspaceId: "ws_alpha" });

    expect(runtimeSnapshotKey({ workspaceId: "ws_alpha" }, "__all__")).not.toBe(alphaBefore);
    expect(runtimeSnapshotKey({ workspaceId: "ws_beta" }, "__all__")).toBe(betaBefore);
  });

  it("a wholesale invalidation advances every scope's generation", async () => {
    const alphaBefore = runtimeSnapshotKey({ workspaceId: "ws_alpha" }, "__all__");
    const betaBefore = runtimeSnapshotKey({ workspaceId: "ws_beta" }, "__all__");

    invalidateRuntimeStoreSnapshots();

    expect(runtimeSnapshotKey({ workspaceId: "ws_alpha" }, "__all__")).not.toBe(alphaBefore);
    expect(runtimeSnapshotKey({ workspaceId: "ws_beta" }, "__all__")).not.toBe(betaBefore);
  });

  it("a read issued after a same-scope write is never served the pre-write snapshot", async () => {
    const preWrite = vi.fn(async () => ({ state: "before" }));
    const postWrite = vi.fn(async () => ({ state: "after" }));
    await getStoreSnapshot(runtimeSnapshotKey({ workspaceId: "ws_alpha" }, "__all__"), preWrite);

    await flushRuntimeStore({}, { workspaceId: "ws_alpha" });

    await expect(
      getStoreSnapshot(runtimeSnapshotKey({ workspaceId: "ws_alpha" }, "__all__"), postWrite)
    ).resolves.toEqual({ state: "after" });
    expect(postWrite).toHaveBeenCalledTimes(1);
  });

  it("a flight started before the write settles for its caller but never repopulates the post-write key", async () => {
    const preKey = runtimeSnapshotKey({ workspaceId: "ws_alpha" }, "__all__");
    let settle!: (value: { state: string }) => void;
    const inFlight = getStoreSnapshot(
      preKey,
      async () =>
        await new Promise<{ state: string }>((resolve) => {
          settle = resolve;
        })
    );

    await flushRuntimeStore({}, { workspaceId: "ws_alpha" });
    const postKey = runtimeSnapshotKey({ workspaceId: "ws_alpha" }, "__all__");
    expect(postKey).not.toBe(preKey);

    settle({ state: "pinned-before-write" });
    // The caller that was already awaiting it still gets its pinned snapshot...
    await expect(inFlight).resolves.toEqual({ state: "pinned-before-write" });
    // ...and nothing was filed under either key.
    expect(runtimeSnapshotCacheSizeForTests()).toBe(0);

    const postWrite = vi.fn(async () => ({ state: "after" }));
    await expect(getStoreSnapshot(postKey, postWrite)).resolves.toEqual({ state: "after" });
    expect(postWrite).toHaveBeenCalledTimes(1);
  });
});

describe("flushRuntimeStore derives the written scope from the store it hydrated", () => {
  beforeEach(() => invalidateRuntimeStoreSnapshots());
  afterEach(() => invalidateRuntimeStoreSnapshots());

  it("bounds the invalidation to the workspace that store was refreshed for", async () => {
    const store = await loadRuntimeStore({ workspaceId: "ws_alpha" });
    const alphaKey = runtimeSnapshotKey({ workspaceId: "ws_alpha" }, "__all__");
    const betaKey = runtimeSnapshotKey({ workspaceId: "ws_beta" }, "__all__");
    const alphaLoader = vi.fn(async () => ({ workspace: "alpha" }));
    const betaLoader = vi.fn(async () => ({ workspace: "beta" }));
    await getStoreSnapshot(alphaKey, alphaLoader);
    await getStoreSnapshot(betaKey, betaLoader);

    // No scope argument: the store itself is the evidence of which scope was written.
    await flushRuntimeStore(store);

    await getStoreSnapshot(runtimeSnapshotKey({ workspaceId: "ws_beta" }, "__all__"), betaLoader);
    expect(betaLoader).toHaveBeenCalledTimes(1);
    await getStoreSnapshot(runtimeSnapshotKey({ workspaceId: "ws_alpha" }, "__all__"), alphaLoader);
    expect(alphaLoader).toHaveBeenCalledTimes(2);
  });

  it("falls back to wholesale for a store it never hydrated", async () => {
    const betaLoader = vi.fn(async () => ({ workspace: "beta" }));
    await getStoreSnapshot(runtimeSnapshotKey({ workspaceId: "ws_beta" }, "__all__"), betaLoader);

    await flushRuntimeStore({ flush: vi.fn(async () => undefined) });

    expect(runtimeSnapshotCacheSizeForTests()).toBe(0);
  });

  it("an explicit scope argument overrides the store's recorded scope", async () => {
    const store = await loadRuntimeStore({ workspaceId: "ws_alpha" });
    const betaLoader = vi.fn(async () => ({ workspace: "beta" }));
    const betaKey = runtimeSnapshotKey({ workspaceId: "ws_beta" }, "__all__");
    await getStoreSnapshot(betaKey, betaLoader);

    await flushRuntimeStore(store, { workspaceId: "ws_beta" });

    await getStoreSnapshot(runtimeSnapshotKey({ workspaceId: "ws_beta" }, "__all__"), betaLoader);
    expect(betaLoader).toHaveBeenCalledTimes(2);
  });
});

// B1 — `resource_share_grants` is the one hydrated read that is NOT confined to the hydrating
// workspace (refresh.ts reads `workspace_id.eq.<ws> OR grantee_workspace_id.eq.<ws>`), and the rows
// it carries feed authorization (canReadResource / redactWarRoomSnapshotForViewer). A grant or
// revoke flushed under the GRANTING workspace must therefore drop the GRANTEE workspace's cached
// snapshot as well, or a revoked share keeps authorizing reads for the rest of the TTL.
describe("cross-workspace share grants widen the invalidation", () => {
  const SHARE = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    resourceKind: "memory" as const,
    resourceId: "memory_surfaces",
    granteeWorkspaceId: "ws_partner",
    permission: "read" as const
  };

  beforeEach(() => invalidateRuntimeStoreSnapshots());
  afterEach(() => invalidateRuntimeStoreSnapshots());

  async function primeGranteeAndBystander(): Promise<{
    grantee: ReturnType<typeof vi.fn>;
    bystander: ReturnType<typeof vi.fn>;
  }> {
    const grantee = vi.fn(async () => ({ workspace: "ws_partner" }));
    const bystander = vi.fn(async () => ({ workspace: "ws_bystander" }));
    await getStoreSnapshot(
      runtimeSnapshotKey({ workspaceId: "ws_partner" }, "resourceAudience"),
      grantee
    );
    await getStoreSnapshot(
      runtimeSnapshotKey({ workspaceId: "ws_bystander" }, "resourceAudience"),
      bystander
    );
    return { grantee, bystander };
  }

  it("granting a share from ws_demo to ws_partner drops ws_partner's cached snapshot", async () => {
    const store = await loadRuntimeStore({ workspaceId: "ws_demo", projectId: "proj_serai" });
    const { grantee, bystander } = await primeGranteeAndBystander();

    store.grantResourceShare(SHARE);
    await flushRuntimeStore(store);

    // ws_partner hydrates this grant (it is the grantee) -> its snapshot must be gone.
    await getStoreSnapshot(
      runtimeSnapshotKey({ workspaceId: "ws_partner" }, "resourceAudience"),
      grantee
    );
    expect(grantee).toHaveBeenCalledTimes(2);
    // A workspace no grant names is still an unrelated scope and keeps its cache.
    await getStoreSnapshot(
      runtimeSnapshotKey({ workspaceId: "ws_bystander" }, "resourceAudience"),
      bystander
    );
    expect(bystander).toHaveBeenCalledTimes(1);
  });

  it("revoking that share under ws_demo drops ws_partner's cached snapshot immediately", async () => {
    const store = await loadRuntimeStore({ workspaceId: "ws_demo", projectId: "proj_serai" });
    const { grant } = store.grantResourceShare(SHARE);
    await flushRuntimeStore(store);
    const { grantee, bystander } = await primeGranteeAndBystander();

    const { grant: revoked } = store.revokeResourceShare({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      grantId: grant.id,
      reason: "lane L11 regression test"
    });
    expect(revoked.revokedAt).toBeTruthy();
    await flushRuntimeStore(store);

    // The revoke is an AUTHORIZATION change: ws_partner must not keep reading through it.
    await getStoreSnapshot(
      runtimeSnapshotKey({ workspaceId: "ws_partner" }, "resourceAudience"),
      grantee
    );
    expect(grantee).toHaveBeenCalledTimes(2);
    await getStoreSnapshot(
      runtimeSnapshotKey({ workspaceId: "ws_bystander" }, "resourceAudience"),
      bystander
    );
    expect(bystander).toHaveBeenCalledTimes(1);
  });

  it("widens for a grant this workspace RECEIVED as well (the row's owner is a third workspace)", async () => {
    const grantorLoader = vi.fn(async () => ({ workspace: "ws_grantor" }));
    const grantorKey = () => runtimeSnapshotKey({ workspaceId: "ws_grantor" }, "resourceAudience");
    await getStoreSnapshot(grantorKey(), grantorLoader);

    // A store hydrated for ws_demo that can see a grant OWNED by ws_grantor: a flush here must drop
    // the owning workspace too, since both hydrations carry the same row.
    const store = {
      snapshot: () => ({
        resourceShareGrants: [{ workspaceId: "ws_grantor", granteeWorkspaceId: "ws_demo" }]
      })
    };
    await flushRuntimeStore(store, { workspaceId: "ws_demo" });

    await getStoreSnapshot(grantorKey(), grantorLoader);
    expect(grantorLoader).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["snapshot() throws", { snapshot: () => { throw new Error("hydration unavailable"); } }],
    ["resourceShareGrants is not an array", { snapshot: () => ({ resourceShareGrants: "nope" }) }]
  ] as Array<[string, unknown]>)(
    "falls back to WHOLESALE when the grant list cannot be READ (%s)",
    async (_label, store) => {
      const bystander = vi.fn(async () => ({ workspace: "ws_bystander" }));
      await getStoreSnapshot(
        runtimeSnapshotKey({ workspaceId: "ws_bystander" }, "resourceAudience"),
        bystander
      );

      await flushRuntimeStore(store, { workspaceId: "ws_demo" });

      expect(runtimeSnapshotCacheSizeForTests()).toBe(0);
    }
  );

  it.each([
    ["no snapshot method", {}],
    ["snapshot without the facet", { snapshot: () => ({}) }],
    ["an empty grant list", { snapshot: () => ({ resourceShareGrants: [] }) }]
  ] as Array<[string, unknown]>)(
    "stays scope-targeted when the store has no share-grant row to persist (%s)",
    async (_label, store) => {
      const bystander = vi.fn(async () => ({ workspace: "ws_bystander" }));
      await getStoreSnapshot(
        runtimeSnapshotKey({ workspaceId: "ws_bystander" }, "resourceAudience"),
        bystander
      );

      await flushRuntimeStore(store, { workspaceId: "ws_demo" });

      await getStoreSnapshot(
        runtimeSnapshotKey({ workspaceId: "ws_bystander" }, "resourceAudience"),
        bystander
      );
      expect(bystander).toHaveBeenCalledTimes(1);
    }
  );

  it("ignores malformed grant rows instead of widening to garbage", async () => {
    const bystander = vi.fn(async () => ({ workspace: "ws_bystander" }));
    await getStoreSnapshot(
      runtimeSnapshotKey({ workspaceId: "ws_bystander" }, "resourceAudience"),
      bystander
    );

    await flushRuntimeStore(
      {
        snapshot: () => ({
          resourceShareGrants: [null, {}, { workspaceId: "" }, { granteeWorkspaceId: 7 }]
        })
      },
      { workspaceId: "ws_demo" }
    );

    await getStoreSnapshot(
      runtimeSnapshotKey({ workspaceId: "ws_bystander" }, "resourceAudience"),
      bystander
    );
    expect(bystander).toHaveBeenCalledTimes(1);
  });
});

// B2 — the invalidation's blast radius is only correct if we know every hydrated read that is not
// filtered by the hydrating workspace's own workspace_id. This re-derives that set on every run and
// pins a disposition for each entry, so an unfiltered read added to one of the SCANNED files cannot
// land without someone deciding what the invalidation owes it.
//
// Scope of the probe, stated honestly: it walks `ctx.select*("<table>"` calls in HYDRATION_SOURCES
// and the lineage helper's local `read("<table>")` calls. The latter share a scoped query builder;
// its physical workspace predicates are also exercised by core's read-selector/cursor tests.
// Reads in other modules or behind differently-named/dynamic helpers remain a hand-audit surface.
describe("non-workspace-scoped hydration reads are enumerated and dispositioned", () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const LINEAGE_READER = "packages/core/src/supabase/version-heads.ts";
  const HYDRATION_SOURCES = [
    "packages/core/src/supabase/refresh.ts",
    "packages/core/src/supabase/repositories/receipts.ts",
    LINEAGE_READER
  ];

  // Disposition for every read whose PostgREST query does not syntactically carry the hydrating
  // workspaceId (or carries it inside a disjunction, which means it can also match other
  // workspaces). Keys are table names; values say what the invalidation does about them.
  const DISPOSITIONS: Record<string, string> = {
    // Scoped, but through a `build` helper defined above the call, so the scan cannot see it.
    resource_version_heads: "scoped-via-builder",
    resource_versions: "scoped-via-builder",
    // Genuinely not workspace-confined:
    owner_api_keys: "ttl-bounded: owner_id; apps/web never writes it through flushRuntimeStore",
    resource_share_grants: "widened: shareGrantWorkspaceIds() adds both workspaces to the invalidation",
    tool_call_receipts: "ttl-bounded: .in(\"id\", …) with no tenant predicate; ids come from the reader's own rows"
  };

  function unconfinedReads(source: string, localLineageReader = false): string[] {
    const call = /ctx\.(select[A-Za-z]*)\(\s*"([a-z0-9_]+)"/g;
    const tables: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = call.exec(source)) !== null) {
      const helper = match[1] ?? "";
      const table = match[2] ?? "";
      const open = source.indexOf("(", match.index + "ctx.".length + helper.length);
      let depth = 0;
      let cursor = open;
      for (; cursor < source.length; cursor += 1) {
        if (source[cursor] === "(") depth += 1;
        else if (source[cursor] === ")") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      const callText = source.slice(open, cursor + 1);
      const workspacePredicate = callText.indexOf("workspaceId");
      // An optional scoped branch does not confine every caller: ensureReceiptsLoaded can
      // return its id-only query before adding the workspace predicate. Conservatively keep
      // any completed return before that predicate in the disposition inventory.
      const returnsBeforeWorkspace = /\breturn\b[^;]*;/.test(callText.slice(0, workspacePredicate));
      const confined = workspacePredicate !== -1 && !returnsBeforeWorkspace && !callText.includes(".or(");
      if (!confined) tables.push(table);
    }
    if (localLineageReader) {
      // Keep both installed-view and missing-view fallback obligations. Discover the literal
      // caller set rather than hard-coding the two existing names into the found inventory.
      for (const read of source.matchAll(/\bread\(\s*"([a-z0-9_]+)"/g)) tables.push(read[1]!);
    }
    return tables;
  }

  it.each([
    ["unconditional workspace predicate", `ctx.selectRows("fixture", "*", (query) => query.eq("workspace_id", workspaceId))`, []],
    ["optional scope with an early return", `ctx.selectRows("fixture", "*", (query) => {
      query = query.in("id", chunk);
      if (!scope) return query;
      query = query.eq("workspace_id", scope.workspaceId);
      return query;
    })`, ["fixture"]],
    ["optional scope with a braced early return", `ctx.selectRows("fixture", "*", (query) => {
      if (!scope) { return query; }
      return query.eq("workspace_id", scope.workspaceId);
    })`, ["fixture"]],
    ["workspace disjunction", `ctx.selectRows("fixture", "*", (query) => query.or("workspace_id.eq." + workspaceId + ",grantee_workspace_id.eq." + workspaceId))`, ["fixture"]]
  ] as const)("classifies %s without hiding unconfined branches", (_label, source, expected) => {
    expect(unconfinedReads(source)).toEqual(expected);
  });

  it("finds the hydration reads it is meant to scan (the scan itself is not silently empty)", () => {
    const all = HYDRATION_SOURCES.flatMap((file) => {
      const source = readFileSync(resolve(repoRoot, file), "utf8");
      return [...source.matchAll(/ctx\.(select[A-Za-z]*)\(\s*"([a-z0-9_]+)"/g)];
    });
    expect(all.length).toBeGreaterThan(50);
  });

  it("every SCANNED read that is not workspace-confined has a recorded disposition", () => {
    const found = new Set(
      HYDRATION_SOURCES.flatMap((file) => unconfinedReads(
        readFileSync(resolve(repoRoot, file), "utf8"), file === LINEAGE_READER
      ))
    );
    // Exact equality in BOTH directions: a new unfiltered read IN THESE FILES fails here, and a read
    // that becomes workspace-confined must be removed from the table rather than left as stale
    // doctrine.
    expect([...found].sort()).toEqual(Object.keys(DISPOSITIONS).sort());
  });

  it("the three genuinely cross-tenant reads are named in the invalidation's own documentation", () => {
    const source = readFileSync(resolve(repoRoot, "apps/web/lib/runtime-store.ts"), "utf8");
    for (const table of ["resource_share_grants", "owner_api_keys", "tool_call_receipts"]) {
      expect(source, `runtime-store.ts must state what the invalidation owes ${table}`).toContain(table);
    }
  });

  it("resource_share_grants is the only one with a code path, and it is wired into the flush", () => {
    const source = readFileSync(resolve(repoRoot, "apps/web/lib/runtime-store.ts"), "utf8");
    const flush = source.slice(source.indexOf("export async function flushRuntimeStore"));
    expect(flush).toContain("shareGrantWorkspaceIds(store)");
    expect(flush).toContain("crossWorkspaceIds === null ? undefined");
  });
});
