import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, JsonlHubStore, SqliteHubStore } from "@serai/core";
import { authorizeWebViewer } from "../lib/actor-auth";
import type { DbClient } from "../lib/db";
import { getStoreSnapshot, invalidateRuntimeStoreSnapshots } from "../lib/runtime-snapshot-cache";

const NOW = "2026-09-08T00:00:00.000Z";
const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
type LocalStore = JsonlHubStore | SqliteHubStore;
let directory: string;
const stores: LocalStore[] = [];

// Only the authenticated session is supplied at the edge. Cache, backend selection, journal
// writes and current principal reads are real; these tests never mock a database or core.
function session(userId: string | null): DbClient {
  return {
    kind: "supabase",
    client: {
      auth: {
        getUser: async () => ({
          data: { user: userId ? { id: userId, email: "fixture@example.com", user_metadata: {} } : null },
          error: userId ? null : { message: "No session" }
        })
      }
    }
  } as unknown as DbClient;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("SERAI_ACCESS_MODE", "open");
  vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
  vi.stubEnv("SERAI_IGNORE_DOTENV", "1");
  vi.stubEnv("SERAI_WEB_STORE_SNAPSHOT_TTL_MS", "60000");
  vi.stubEnv("SERAI_STORE_MODE", "");
  vi.stubEnv("SUPABASE_URL", "");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
  directory = mkdtempSync(join(tmpdir(), "serai-web-current-principal-"));
  invalidateRuntimeStoreSnapshots();
});

afterEach(() => {
  for (const store of stores.splice(0)) {
    if (store instanceof SqliteHubStore) store.close();
  }
  invalidateRuntimeStoreSnapshots();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function openStore(kind: "jsonl" | "sqlite"): LocalStore {
  const file = join(directory, kind === "sqlite" ? "store.sqlite" : "store.jsonl");
  vi.stubEnv("SERAI_STORE_PATH", file);
  vi.stubEnv("SERAI_STORE_MODE", kind === "sqlite" ? "sqlite" : "");
  const store = kind === "sqlite"
    ? new SqliteHubStore(createDemoDataset(), file)
    : new JsonlHubStore(createDemoDataset(), file);
  stores.push(store);
  return store;
}

describe.each(["jsonl", "sqlite"] as const)("web current principal with a %s authority", (kind) => {
  it("refuses an independently disabled seat on the same content cache hit without waiting for TTL", async () => {
    const initial = openStore(kind);
    const member = initial.snapshot().members.find((item) => item.userId === "user_ayse")!;
    initial.updateWorkspaceMember({ ...member });
    let contentLoads = 0;
    const content = () => getStoreSnapshot(`principal-content:${kind}`, async () => {
      contentLoads += 1;
      return openStore(kind);
    });
    const cached = await content();
    const before = structuredClone(cached.snapshot());
    await expect(authorizeWebViewer(session("user_ayse"), cached.snapshot(), scope))
      .resolves.toMatchObject({ viewer: { role: "editor" } });

    const independentWriter = openStore(kind);
    independentWriter.updateWorkspaceMember({ ...member, status: "disabled", disabledAt: NOW });

    expect(await content()).toBe(cached);
    expect(contentLoads).toBe(1);
    expect(cached.snapshot()).toEqual(before);
    await expect(authorizeWebViewer(session("user_ayse"), cached.snapshot(), scope))
      .rejects.toMatchObject({ status: 403, message: "You do not have access to this workspace." });
    expect(cached.snapshot()).toEqual(before);
  });

  it("uses current owned-seat retirement instead of the still-cached actor", async () => {
    const initial = openStore(kind);
    initial.updateWorkspaceMember({ ...initial.snapshot().members.find((item) => item.userId === "user_ayse")! });
    const cached = await getStoreSnapshot(`principal-content:${kind}`, async () => openStore(kind));
    const before = structuredClone(cached.snapshot());
    const first = await authorizeWebViewer(session("user_avenox"), cached.snapshot(), scope);
    expect(first.ownedSeatId).toBe("agent_codex");

    const independentWriter = openStore(kind);
    const actor = independentWriter.snapshot().actors.find((item) => item.id === first.ownedSeatId)!;
    independentWriter.appendActor({ ...actor, metadata: { ...actor.metadata, retired: true } });
    const current = await authorizeWebViewer(session("user_avenox"), cached.snapshot(), {
      ...scope, requestedActorId: first.ownedSeatId
    });
    expect(current.ownedSeatId).not.toBe(first.ownedSeatId);
    expect(current.viewer.role).toBe("owner");
    expect(cached.snapshot()).toEqual(before);
  });

  it("uses current workspace ownership while preserving its precedence over a disabled member row", async () => {
    const initial = openStore(kind);
    const member = initial.snapshot().members.find((item) => item.userId === "user_avenox");
    if (member) initial.updateWorkspaceMember({ ...member, status: "disabled", disabledAt: NOW });
    const cached = await getStoreSnapshot(`principal-content:${kind}`, async () => openStore(kind));
    const before = structuredClone(cached.snapshot());
    expect((await authorizeWebViewer(session("user_avenox"), cached.snapshot(), scope)).viewer.role).toBe("owner");

    const independentWriter = openStore(kind);
    const workspace = independentWriter.snapshot().workspaces.find((item) => item.id === scope.workspaceId)!;
    independentWriter.appendWorkspace({ ...workspace, ownerId: "user_ayse" });
    await expect(authorizeWebViewer(session("user_avenox"), cached.snapshot(), scope))
      .rejects.toMatchObject({ status: 403, message: "You do not have access to this workspace." });
    expect(cached.snapshot()).toEqual(before);
  });

  it("uses current viewer crew membership without rewriting cached content", async () => {
    const initial = openStore(kind);
    initial.appendResourceCrew({
      ...scope, id: "crew_current", scope: "project", name: "Fixture crew", slug: "fixture-crew",
      createdBy: "user_avenox", createdAt: NOW
    });
    const membership = {
      id: "crew_member_current", workspaceId: scope.workspaceId, crewId: "crew_current",
      ownerId: "user_ayse", addedBy: "user_avenox", createdAt: NOW
    };
    initial.appendResourceCrewMember(membership);
    const cached = await getStoreSnapshot(`principal-content:${kind}`, async () => openStore(kind));
    const before = structuredClone(cached.snapshot());
    expect((await authorizeWebViewer(session("user_ayse"), cached.snapshot(), scope)).viewer.crewIds)
      .toContain("crew_current");

    const independentWriter = openStore(kind);
    independentWriter.appendResourceCrewMember({ ...membership, ownerId: "user_reader" });
    expect((await authorizeWebViewer(session("user_ayse"), cached.snapshot(), scope)).viewer.crewIds)
      .not.toContain("crew_current");
    expect(cached.snapshot()).toEqual(before);
  });
});

describe("web principal read failure boundaries", () => {
  it.each(["owner", "project"] as const)("attributes from the current trusted %s binding instead of cached context", async (change) => {
    const content = createDemoDataset();
    const current = createDemoDataset();
    const actor = current.actors.find((item) => item.id === "agent_codex")!;
    if (change === "owner") actor.ownerId = "user_ayse";
    else actor.projectId = "proj_avenoxos";
    const authority = new InMemoryHubStore(current);
    const result = await authorizeWebViewer(session("user_avenox"), content, {
      ...scope, requestedActorId: "agent_codex"
    }, async () => authority.snapshot());
    expect(result.ownedSeatId).toBe("agent_claude_code");
    expect(content.actors.find((item) => item.id === "agent_codex")).toMatchObject({
      ownerId: "user_avenox", projectId: scope.projectId
    });
  });

  it("refuses current-authority read failure without using an active cached seat", async () => {
    await expect(authorizeWebViewer(session("user_ayse"), createDemoDataset(), scope, async () => {
      throw new Error("Current principal fixture is unavailable");
    })).rejects.toThrow("Current principal fixture is unavailable");
  });

  it.each(["unauthenticated", "closed-beta"] as const)("refuses %s before loading any authority rows", async (kind) => {
    if (kind === "closed-beta") {
      vi.stubEnv("SERAI_ACCESS_MODE", "closed");
      vi.stubEnv("SERAI_ACCESS_ALLOWLIST", "");
    }
    let authorityReads = 0;
    await expect(authorizeWebViewer(session(kind === "unauthenticated" ? null : "user_ayse"), createDemoDataset(), scope, async () => {
      authorityReads += 1;
      return createDemoDataset();
    })).rejects.toMatchObject({ status: kind === "unauthenticated" ? 401 : 403 });
    expect(authorityReads).toBe(0);
  });
});
