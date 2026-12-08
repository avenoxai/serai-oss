import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { persistResourceMarking } from "../src/supabase/repositories/sharing.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { canReadResource } from "../src/sharing/visibility.js";
import type { ResourceMarking } from "../src/types.js";

const NOW = "2026-10-07T12:00:00.000Z";
const EARLIER = "2026-01-02T03:04:05.000Z";
const resourceId = "marking-point-read-fixture";

describe("resource marking write point read", () => {
  let directory: string;
  const sqliteStores: SqliteHubStore[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    directory = mkdtempSync(join(tmpdir(), "serai-marking-point-read-"));
  });

  afterEach(() => {
    for (const store of sqliteStores.splice(0)) store.close();
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it.each(["memory", "jsonl", "sqlite"] as const)(
    "%s preserves an existing ceiling, creator, and creation instant when an update omits them",
    (backend) => {
      const dataset = createDemoDataset();
      dataset.resourceMarkings.push({
        id: "existing-marking",
        workspaceId: "ws_demo",
        resourceKind: "memory",
        resourceId,
        audience: "seat-private",
        maxAudience: "project-shared",
        seatOwnerId: "user_avenox",
        createdBy: "user_creator",
        createdAt: EARLIER,
        updatedAt: EARLIER
      });
      const store = backend === "jsonl"
        ? new JsonlHubStore(dataset, join(directory, "store.jsonl"))
        : backend === "sqlite"
          ? new SqliteHubStore(dataset, join(directory, "store.sqlite"))
          : new InMemoryHubStore(dataset);
      if (store instanceof SqliteHubStore) sqliteStores.push(store);

      const updated = store.markResourceAudience({
        workspaceId: "ws_demo",
        resourceKind: "memory",
        resourceId,
        audience: "project-shared",
        projectId: "proj_serai"
      });

      expect(updated).toEqual(expect.objectContaining({
        maxAudience: "project-shared",
        createdBy: "user_creator",
        createdAt: EARLIER,
        updatedAt: NOW
      }));
    }
  );

  it.each(["memory", "jsonl", "sqlite"] as const)(
    "%s refuses an update that widens past the existing ceiling and leaves the marking untouched",
    (backend) => {
      const dataset = createDemoDataset();
      dataset.resourceMarkings.push({
        id: "existing-marking",
        workspaceId: "ws_demo",
        resourceKind: "memory",
        resourceId,
        audience: "seat-private",
        maxAudience: "project-shared",
        seatOwnerId: "user_avenox",
        createdBy: "user_creator",
        createdAt: EARLIER,
        updatedAt: EARLIER
      });
      const store = backend === "jsonl"
        ? new JsonlHubStore(dataset, join(directory, "store.jsonl"))
        : backend === "sqlite"
          ? new SqliteHubStore(dataset, join(directory, "store.sqlite"))
          : new InMemoryHubStore(dataset);
      if (store instanceof SqliteHubStore) sqliteStores.push(store);

      expect(() => store.markResourceAudience({
        workspaceId: "ws_demo",
        resourceKind: "memory",
        resourceId,
        audience: "workspace-shared"
      })).toThrow(/^Audience workspace-shared exceeds the resource ceiling project-shared\.$/);
      expect(store.snapshot().resourceMarkings.find((item) => item.resourceId === resourceId)).toEqual(
        expect.objectContaining({ audience: "seat-private", maxAudience: "project-shared", updatedAt: EARLIER })
      );
    }
  );

  it("Supabase point-reads the durable marking immediately before upsert", async () => {
    let written: Record<string, unknown> | undefined;
    const durable = {
      created_by: "00000000-0000-4000-8000-000000000111",
      created_at: EARLIER,
      max_audience: "project-shared"
    };
    const ctx = {
      resolveAlias: (value: string) => value,
      selectRows: vi.fn().mockResolvedValue([durable]),
      upsert: vi.fn(async (_table: string, row: Record<string, unknown>) => { written = row; })
    } as unknown as SupabaseStoreContext;
    const stale: ResourceMarking = {
      id: "stale-marking",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      resourceKind: "memory",
      resourceId: "00000000-0000-4000-8000-000000000002",
      audience: "project-shared",
      projectId: "00000000-0000-4000-8000-000000000003",
      createdAt: NOW,
      updatedAt: NOW
    };

    await persistResourceMarking(ctx, stale);

    expect(ctx.selectRows).toHaveBeenCalledWith(
      "resource_scope_bindings",
      "created_by,created_at,max_audience",
      expect.any(Function)
    );
    expect(written).toEqual(expect.objectContaining({
      created_by: durable.created_by,
      created_at: EARLIER,
      max_audience: "project-shared"
    }));
  });

  it("Supabase still honors an explicit ceiling clear after the point read", async () => {
    let written: Record<string, unknown> | undefined;
    const ctx = {
      resolveAlias: (value: string) => value,
      selectRows: vi.fn().mockResolvedValue([{ max_audience: "project-shared" }]),
      upsert: vi.fn(async (_table: string, row: Record<string, unknown>) => { written = row; })
    } as unknown as SupabaseStoreContext;
    const marking: ResourceMarking = {
      id: "marking",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      resourceKind: "memory",
      resourceId: "00000000-0000-4000-8000-000000000002",
      audience: "seat-private",
      seatOwnerId: "00000000-0000-4000-8000-000000000003",
      createdAt: NOW,
      updatedAt: NOW
    };

    await persistResourceMarking(ctx, marking, { clearMaxAudience: true });

    expect(written?.max_audience).toBeNull();
  });

  it("Supabase writes a new marking when the keyed read is empty", async () => {
    let written: Record<string, unknown> | undefined;
    const ctx = {
      resolveAlias: (value: string) => value,
      selectRows: vi.fn().mockResolvedValue([]),
      upsert: vi.fn(async (_table: string, row: Record<string, unknown>) => { written = row; })
    } as unknown as SupabaseStoreContext;
    const marking = {
      workspaceId: "00000000-0000-4000-8000-000000000001",
      resourceKind: "memory",
      resourceId: "00000000-0000-4000-8000-000000000002",
      audience: "workspace-shared",
      createdBy: "00000000-0000-4000-8000-000000000003",
      createdAt: NOW,
      updatedAt: NOW
    } as ResourceMarking;

    await persistResourceMarking(ctx, marking);

    expect(written).toEqual(expect.objectContaining({
      created_by: marking.createdBy,
      created_at: NOW,
      max_audience: null
    }));
  });

  it("refuses a stale-snapshot write that would widen past the durable ceiling, before any upsert", async () => {
    const ctx = {
      resolveAlias: (value: string) => value,
      selectRows: vi.fn().mockResolvedValue([{ max_audience: "project-shared" }]),
      upsert: vi.fn()
    } as unknown as SupabaseStoreContext;
    // The snapshot did not hold the ceiling, so the orchestrator built a marking without one.
    const widening = {
      workspaceId: "00000000-0000-4000-8000-000000000001",
      resourceKind: "memory",
      resourceId: "00000000-0000-4000-8000-000000000002",
      audience: "workspace-shared",
      createdAt: NOW,
      updatedAt: NOW
    } as ResourceMarking;

    await expect(persistResourceMarking(ctx, widening))
      .rejects.toThrow(/^Resource audience exceeds the durable resource ceiling\.$/);
    expect(ctx.upsert).not.toHaveBeenCalled();
  });

  it("still writes an explicit ceiling clear even when the new audience exceeds the old durable ceiling", async () => {
    let written: Record<string, unknown> | undefined;
    const ctx = {
      resolveAlias: (value: string) => value,
      selectRows: vi.fn().mockResolvedValue([{ max_audience: "seat-private" }]),
      upsert: vi.fn(async (_table: string, row: Record<string, unknown>) => { written = row; })
    } as unknown as SupabaseStoreContext;
    const marking = {
      workspaceId: "00000000-0000-4000-8000-000000000001",
      resourceKind: "memory",
      resourceId: "00000000-0000-4000-8000-000000000002",
      audience: "workspace-shared",
      createdAt: NOW,
      updatedAt: NOW
    } as ResourceMarking;

    await persistResourceMarking(ctx, marking, { clearMaxAudience: true });

    expect(written).toEqual(expect.objectContaining({ audience: "workspace-shared", max_audience: null }));
  });

  it("propagates a point-read failure without attempting the write", async () => {
    const ctx = {
      resolveAlias: (value: string) => value,
      selectRows: vi.fn().mockRejectedValue(new Error("fixture read failed")),
      upsert: vi.fn()
    } as unknown as SupabaseStoreContext;
    const marking = {
      workspaceId: "00000000-0000-4000-8000-000000000001",
      resourceKind: "memory",
      resourceId: "00000000-0000-4000-8000-000000000002",
      audience: "workspace-shared",
      createdAt: NOW,
      updatedAt: NOW
    } as ResourceMarking;

    await expect(persistResourceMarking(ctx, marking)).rejects.toThrow(/^fixture read failed$/);
    expect(ctx.upsert).not.toHaveBeenCalled();
  });
});

// Exercise the actual client, queue, flush and served authorization projection, without
// replacing a database or any core internals. The fixture speaks PostgREST over loopback.
describe("served Supabase marking after persistence", () => {
  const workspaceId = "00000000-0000-4000-8000-000000000001";
  const resourceId = "00000000-0000-4000-8000-000000000002";
  const seatOwnerId = "00000000-0000-4000-8000-000000000003";
  const administrator = { workspaceId, ownerId: "another-seat", role: "admin" as const };
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    vi.useRealTimers();
  });

  function marking(overrides: Partial<ResourceMarking> = {}): ResourceMarking {
    return { id: "served-marking", workspaceId, resourceKind: "memory", resourceId,
      audience: "seat-private", seatOwnerId, createdAt: NOW, updatedAt: NOW, ...overrides };
  }

  async function fixture(prior?: ResourceMarking) {
    const state = { failRead: false, failWrite: false, written: [] as Record<string, unknown>[] };
    const durable = { workspace_id: workspaceId, resource_kind: "memory", resource_id: resourceId,
      created_by: seatOwnerId, created_at: EARLIER, max_audience: "seat-private" };
    const server = createServer(async (request, response) => {
      response.setHeader("Content-Type", "application/json");
      const url = new URL(request.url!, "http://localhost");
      if (url.pathname !== "/rest/v1/resource_scope_bindings") {
        response.writeHead(404).end(JSON.stringify({ message: "unexpected fixture request" }));
        return;
      }
      if ((request.method === "GET" && state.failRead) || (request.method === "POST" && state.failWrite)) {
        response.writeHead(403).end(JSON.stringify({ code: "42501", message: "fixture refused request" }));
        return;
      }
      if (request.method === "GET") {
        const matched = ["workspace_id", "resource_kind", "resource_id"].every(
          (key) => url.searchParams.get(key) === `eq.${durable[key as keyof typeof durable]}`
        );
        response.end(JSON.stringify(matched ? [durable] : []));
      } else if (request.method === "POST") {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        state.written.push(JSON.parse(body) as Record<string, unknown>);
        response.writeHead(201).end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    });
    const port = (server.address() as { port: number }).port;
    const seed = createDemoDataset();
    seed.resourceMarkings = prior ? [prior] : [];
    const store = new SupabaseHubStore(seed, { url: `http://127.0.0.1:${port}`,
      serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_marking"].join("-") });
    return { store, state };
  }

  it("serves the recovered ceiling and creator after a successful flush", async () => {
    const { store, state } = await fixture();
    const updated = store.appendResourceMarking(marking());
    await store.flush();
    expect(state.written[0]).toMatchObject({ max_audience: "seat-private", created_by: seatOwnerId, created_at: EARLIER });
    expect(store.snapshot().resourceMarkings[0]).toMatchObject({ maxAudience: "seat-private", createdBy: seatOwnerId, createdAt: EARLIER });
    expect(canReadResource({ marking: store.snapshot().resourceMarkings[0]!, viewer: administrator })).toBe(false);
    expect(updated.maxAudience).toBe("seat-private");
  });

  it.each(["read", "ceiling", "write"] as const)("restores the prior authorization projection after a %s refusal", async (failure) => {
    const prior = marking({ maxAudience: "seat-private", createdAt: EARLIER });
    const { store, state } = await fixture(prior);
    state.failRead = failure === "read";
    state.failWrite = failure === "write";
    store.appendResourceMarking(marking({ audience: failure === "ceiling" ? "workspace-shared" : "seat-private" }));
    await expect(store.flush()).rejects.toThrow();
    expect(store.snapshot().resourceMarkings).toEqual([prior]);
    expect(canReadResource({ marking: store.snapshot().resourceMarkings[0]!, viewer: administrator })).toBe(false);
    expect(state.written).toHaveLength(0);
  });

  it("does not reconcile an earlier success over a newer optimistic update", async () => {
    const { store } = await fixture();
    const earlier = store.appendResourceMarking(marking());
    const newer = store.appendResourceMarking(marking({ maxAudience: "workspace-shared", audience: "workspace-shared" }));
    await store.flush();
    expect(store.snapshot().resourceMarkings[0]).toBe(newer);
    expect(newer.maxAudience).toBe("workspace-shared");
    expect(earlier.maxAudience).toBe("seat-private");
  });

  it("removes all refused optimistic markings when neither queued write became durable", async () => {
    const { store, state } = await fixture();
    state.failWrite = true;
    store.appendResourceMarking(marking());
    store.appendResourceMarking(marking({ updatedAt: "2026-10-08T12:00:00.000Z" }));
    await expect(store.flush()).rejects.toThrow();
    expect(store.snapshot().resourceMarkings).toEqual([]);
  });
});
