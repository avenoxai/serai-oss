import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, type HubDataset } from "@serai/core";
import { CLOSED_BETA_DENIAL } from "../lib/access-control";
import {
  authorizeWebSession,
  authorizeWebViewer as authorizeWebViewerWithAuthority,
  isWriteCapableRole,
  WebAuthError,
  withWebMutationAuth as withWebMutationAuthWithAuthority
} from "../lib/actor-auth";
import type { DbClient } from "../lib/db";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OPERATOR_EMAIL = "operator@serai.run";

// Each principal case has its own real current store. Production independently loads current
// authority; the content-cache/independent-writer boundary is covered in actor-auth-current-principal.
function authorizeWebViewer(db: DbClient, dataset: HubDataset, scope: Parameters<typeof authorizeWebViewerWithAuthority>[2]) {
  const authority = new InMemoryHubStore(dataset);
  return authorizeWebViewerWithAuthority(db, dataset, scope, async () => authority.snapshot());
}

function withWebMutationAuth(db: DbClient, dataset: HubDataset, scope: Parameters<typeof withWebMutationAuthWithAuthority>[2]) {
  const authority = new InMemoryHubStore(dataset);
  return withWebMutationAuthWithAuthority(db, dataset, scope, async () => authority.snapshot());
}

// Test double for the injected db client. We only stub the auth SESSION (the input to the
// authorization logic) — the real @serai/core viewer resolvers + the real demo dataset are
// exercised end-to-end. No database is mocked.
//
// The session carries an email because the pre-launch gate reads one; a caller that passes
// `{ id }` alone models a session whose email is unreadable, which the closed gate denies.
function supabaseDb(user: { id: string; email?: string } | null): DbClient {
  return {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: {
      auth: {
        getUser: async () =>
          user
            ? { data: { user: { user_metadata: {}, ...user } }, error: null }
            : { data: { user: null }, error: { message: "no session" } }
      }
    }
  } as unknown as DbClient;
}

const demoDb = { kind: "demo", reason: "explicit-demo" } as DbClient;

// Precondition for every suite below except the pre-launch-gate suite: these tests pin the
// OPEN product's authorization semantics (membership + seat capability). The access flag fails
// safe to "closed" when unset, so the open posture has to be declared, not inherited.
beforeEach(() => {
  vi.stubEnv("SERAI_ACCESS_MODE", "open");
});

afterEach(() => {
  vi.unstubAllEnvs();
});


describe("authorizeWebViewer", () => {
  it("demo mode trusts the client-supplied actor (public seed data, no auth)", async () => {
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    const res = await authorizeWebViewer(demoDb, createDemoDataset(), {
      workspaceId: WS,
      projectId: PROJECT,
      requestedActorId: "agent_codex"
    });
    expect(res.source).toBe("demo");
    expect(res.actorId).toBe("agent_codex");
    expect(res.viewer.workspaceId).toBe(WS);
  });

  it("fails closed in demo mode when a live service-role runtime store env is present (split-brain)", async () => {
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-role-key");
    vi.stubEnv("SERAI_RUNTIME_MODE", "");
    vi.stubEnv("SERAI_FORCE_DEMO", "");
    // The demo (no-auth) viewer path must not run while the store env would build the
    // RLS-bypassing service-role store over real tenant data.
    await expect(
      authorizeWebViewer(demoDb, createDemoDataset(), {
        workspaceId: WS,
        projectId: PROJECT,
        requestedActorId: "agent_codex"
      })
    ).rejects.toThrow(/misconfiguration/i);
  });

  it("supabase mode rejects an unauthenticated request with 401", async () => {
    await expect(
      authorizeWebViewer(supabaseDb(null), createDemoDataset(), { workspaceId: WS, projectId: PROJECT })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 401 });
  });

  it("supabase mode rejects a non-member session with 403", async () => {
    await expect(
      authorizeWebViewer(supabaseDb({ id: "user_ghost_not_a_member" }), createDemoDataset(), {
        workspaceId: WS,
        projectId: PROJECT
      })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 403 });
  });

  it("supabase mode binds identity to the verified session owner and IGNORES client actorId", async () => {
    const ds = createDemoDataset();
    const res = await authorizeWebViewer(supabaseDb({ id: "user_avenox" }), ds, {
      workspaceId: WS,
      projectId: PROJECT,
      requestedActorId: "agent_evil_not_owned" // spoof attempt — must be ignored
    });
    expect(res.source).toBe("session");
    expect(res.ownerId).toBe("user_avenox");
    expect(res.viewer.ownerId).toBe("user_avenox");
    expect(res.viewer.role).toBeDefined();
    // the acting actor is a seat OWNED by the session user, never the client-supplied one
    expect(res.actorId).not.toBe("agent_evil_not_owned");
    const seat = ds.actors.find((a) => a.id === res.actorId);
    expect(seat?.ownerId).toBe("user_avenox");
  });

  it("supabase mode attributes project-scoped requests to an owned seat in that project", async () => {
    const ds = createDemoDataset();
    const baseSeat = ds.actors.find((actor) => actor.id === "agent_codex");
    expect(baseSeat).toBeDefined();
    ds.actors.push({
      ...baseSeat!,
      id: "agent_avenoxos",
      projectId: "proj_avenoxos",
      label: "AvenoxOS Agent",
      displayName: "AvenoxOS Agent"
    });

    const res = await authorizeWebViewer(supabaseDb({ id: "user_avenox" }), ds, {
      workspaceId: WS,
      projectId: "proj_avenoxos",
      requestedActorId: "agent_codex"
    });

    expect(res.actorId).toBe("agent_avenoxos");
    expect(res.ownedSeatId).toBe("agent_avenoxos");
    expect(res.viewer.projectId).toBe("proj_avenoxos");
  });

  it("never implicitly attributes a verified session to a retired seat", async () => {
    const ds = createDemoDataset();
    ds.actors.find((actor) => actor.id === "agent_codex")!.metadata = { retired: true };
    const res = await authorizeWebViewer(supabaseDb({ id: "user_avenox" }), ds, {
      workspaceId: WS,
      projectId: PROJECT,
      requestedActorId: "agent_codex"
    });
    expect(res.actorId).toBe("agent_claude_code");
    expect(res.ownedSeatId).toBe("agent_claude_code");
    expect(res.viewer.role).toBe("owner");
  });

  it("retains the verified human principal when every owned seat is retired", async () => {
    const ds = createDemoDataset();
    for (const actor of ds.actors) actor.metadata = { retired: true };
    const res = await withWebMutationAuth(supabaseDb({ id: "user_avenox" }), ds, {
      workspaceId: WS,
      projectId: PROJECT,
      requestedActorId: "agent_codex"
    });
    expect(res.actorId).toBe("user_avenox");
    expect(res.ownedSeatId).toBeUndefined();
    expect(res.viewer.role).toBe("owner");
  });

  it.each(["invited", "disabled"] as const)("refuses a %s member session even when a requested owned actor exists", async (status) => {
    const ds = createDemoDataset();
    ds.members.find((member) => member.userId === "user_ayse")!.status = status;
    ds.actors.find((actor) => actor.id === "agent_codex")!.ownerId = "user_ayse";
    await expect(authorizeWebViewer(supabaseDb({ id: "user_ayse" }), ds, {
      workspaceId: WS, projectId: PROJECT, requestedActorId: "agent_codex"
    })).rejects.toMatchObject({ status: 403, message: "You do not have access to this workspace." });
  });

  it("uses an owned workspace actor when the requested project has only retired actors", async () => {
    const ds = createDemoDataset();
    const base = ds.actors.find((actor) => actor.id === "agent_codex")!;
    for (const actor of ds.actors) actor.metadata = { retired: true };
    ds.actors.push({ ...base, id: "workspace_actor", projectId: undefined, metadata: {} });
    ds.actors.unshift({ ...base, id: "foreign_actor", workspaceId: "foreign", metadata: {} });
    const res = await authorizeWebViewer(supabaseDb({ id: "user_avenox" }), ds, {
      workspaceId: WS, projectId: PROJECT, requestedActorId: "foreign_actor"
    });
    expect(res.actorId).toBe("workspace_actor");
    expect(res.ownedSeatId).toBe("workspace_actor");
  });

  it("preserves project actors as eligible attribution for a workspace-wide human request", async () => {
    const res = await authorizeWebViewer(supabaseDb({ id: "user_avenox" }), createDemoDataset(), { workspaceId: WS });
    expect(res.actorId).toBe("agent_codex");
  });

  it("requireWrite rejects a read-only viewer member with 403", async () => {
    // user_reader is a viewer member (read-only); membership alone is not enough for a write path.
    await expect(
      authorizeWebViewer(supabaseDb({ id: "user_reader" }), createDemoDataset(), {
        workspaceId: WS,
        projectId: PROJECT,
        requireWrite: true
      })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 403 });
  });

  it("requireWrite admits write-capable members (editor/owner)", async () => {
    for (const id of ["user_ayse", "user_avenox"]) {
      const res = await authorizeWebViewer(supabaseDb({ id }), createDemoDataset(), {
        workspaceId: WS,
        projectId: PROJECT,
        requireWrite: true
      });
      expect(res.ownerId).toBe(id);
    }
  });

  it("a viewer member is still admitted for read paths (requireWrite is opt-in)", async () => {
    const res = await authorizeWebViewer(supabaseDb({ id: "user_reader" }), createDemoDataset(), {
      workspaceId: WS,
      projectId: PROJECT
    });
    expect(res.viewer.role).toBe("viewer");
  });

  it("exports WebAuthError carrying the HTTP status", () => {
    const err = new WebAuthError(403, "nope");
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(403);
    expect(err.name).toBe("WebAuthError");
  });

  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", true],
    ["operator", false],
    ["viewer", false],
    [undefined, false]
  ] as const)("isWriteCapableRole(%s) === %s", (role, expected) => {
    expect(isWriteCapableRole(role)).toBe(expected);
  });
});

describe("withWebMutationAuth", () => {
  it("forces the write gate on: a read-only viewer is rejected 403 even though the caller passes no requireWrite", async () => {
    // This is the silent-bypass the wrapper exists to prevent — its scope type omits
    // requireWrite, so a mutation route cannot accidentally authorize a viewer seat.
    await expect(
      withWebMutationAuth(supabaseDb({ id: "user_reader" }), createDemoDataset(), { workspaceId: WS, projectId: PROJECT })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 403 });
  });

  it("admits a write-capable member and returns the authorized actor", async () => {
    const res = await withWebMutationAuth(supabaseDb({ id: "user_avenox" }), createDemoDataset(), { workspaceId: WS, projectId: PROJECT });
    expect(res.ownerId).toBe("user_avenox");
    expect(res.source).toBe("session");
    expect(isWriteCapableRole(res.viewer.role)).toBe(true);
  });

  it("rejects an unauthenticated request with 401", async () => {
    await expect(
      withWebMutationAuth(supabaseDb(null), createDemoDataset(), { workspaceId: WS, projectId: PROJECT })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 401 });
  });

  it("rejects a non-member with 403", async () => {
    await expect(
      withWebMutationAuth(supabaseDb({ id: "user_ghost_not_a_member" }), createDemoDataset(), { workspaceId: WS, projectId: PROJECT })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 403 });
  });

  it("still serves the no-auth demo path (parity with authorizeWebViewer)", async () => {
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    const res = await withWebMutationAuth(demoDb, createDemoDataset(), { workspaceId: WS, projectId: PROJECT, requestedActorId: "agent_codex" });
    expect(res.source).toBe("demo");
    expect(res.actorId).toBe("agent_codex");
  });
});

// The API half of the pre-launch gate. middleware.ts deliberately early-returns for /api/*, so
// the presentation gate never sees an API request — a signed-in but non-allowlisted human held
// a valid session and could drive the whole governed API against their own workspace while the
// product was closed. authorizeWebViewer is the structural fix: every governed route funnels
// through it, so the public surface (/api/health, /api/ready, /api/db/ping, /api/waitlist — none calls it) stays exempt
// by construction instead of via a path allowlist that would drift.
describe("authorizeWebViewer pre-launch gate", () => {
  // user_avenox is the demo workspace OWNER — the strongest membership there is. If the gate
  // holds against that seat it holds against every weaker one.
  const MEMBER = { id: "user_avenox", email: "stranger@example.com" };

  it("exposes the same gate for session-backed routes that do not have a workspace scope yet", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", OPERATOR_EMAIL);

    await expect(authorizeWebSession(supabaseDb(MEMBER))).rejects.toMatchObject({
      status: 403,
      message: CLOSED_BETA_DENIAL
    });
    await expect(
      authorizeWebSession(supabaseDb({ id: "user_avenox", email: OPERATOR_EMAIL }))
    ).resolves.toBe("user_avenox");
  });

  it("denies a signed-in, fully-membered, non-allowlisted session with 403 while closed", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", OPERATOR_EMAIL);

    await expect(
      authorizeWebViewer(supabaseDb(MEMBER), createDemoDataset(), { workspaceId: WS, projectId: PROJECT })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 403, message: CLOSED_BETA_DENIAL });
  });

  it("admits an allowlisted operator while closed, case-insensitively", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", "Operator@Serai.RUN");

    const res = await authorizeWebViewer(
      supabaseDb({ id: "user_avenox", email: OPERATOR_EMAIL }),
      createDemoDataset(),
      { workspaceId: WS, projectId: PROJECT }
    );

    expect(res.source).toBe("session");
    expect(res.ownerId).toBe("user_avenox");
  });

  it("defaults to closed when SERAI_ACCESS_MODE is unset (a missing env never opens the API)", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", undefined); // overrides the suite-wide open precondition
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", OPERATOR_EMAIL);

    await expect(
      authorizeWebViewer(supabaseDb(MEMBER), createDemoDataset(), { workspaceId: WS, projectId: PROJECT })
    ).rejects.toMatchObject({ status: 403, message: CLOSED_BETA_DENIAL });
  });

  it("denies rather than failing open when closed with an EMPTY allowlist", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", "");

    await expect(
      authorizeWebViewer(
        supabaseDb({ id: "user_avenox", email: OPERATOR_EMAIL }),
        createDemoDataset(),
        { workspaceId: WS, projectId: PROJECT }
      )
    ).rejects.toMatchObject({ status: 403, message: CLOSED_BETA_DENIAL });
  });

  it("denies a session whose email is unreadable while closed", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", OPERATOR_EMAIL);

    await expect(
      authorizeWebViewer(supabaseDb({ id: "user_avenox" }), createDemoDataset(), {
        workspaceId: WS,
        projectId: PROJECT
      })
    ).rejects.toMatchObject({ status: 403, message: CLOSED_BETA_DENIAL });
  });

  it("still answers 401 before the gate for an unauthenticated request", async () => {
    // Ordering matters: no session means no email to judge, and the caller must be told to
    // authenticate rather than that they are off the list.
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", OPERATOR_EMAIL);

    await expect(
      authorizeWebViewer(supabaseDb(null), createDemoDataset(), { workspaceId: WS, projectId: PROJECT })
    ).rejects.toMatchObject({ status: 401 });
  });

  it("answers the launch status, not a membership signal, for a non-member while closed", async () => {
    // The gate runs BEFORE the membership check, so a stranger probing a workspace id learns
    // only that the product is closed.
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", OPERATOR_EMAIL);

    await expect(
      authorizeWebViewer(
        supabaseDb({ id: "user_ghost_not_a_member", email: "stranger@example.com" }),
        createDemoDataset(),
        { workspaceId: WS, projectId: PROJECT }
      )
    ).rejects.toMatchObject({ status: 403, message: CLOSED_BETA_DENIAL });
  });

  it("consults no allowlist once the launch flag is flipped to open", async () => {
    // Nobody is listed; open must not care. This is what proves the gate is genuinely
    // flag-driven rather than an always-on wall.
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", "");

    const res = await authorizeWebViewer(
      supabaseDb({ id: "user_avenox", email: "anyone@example.com" }),
      createDemoDataset(),
      { workspaceId: WS, projectId: PROJECT }
    );

    expect(res.ownerId).toBe("user_avenox");
  });

  it("leaves demo mode untouched while closed (cloned seed data, no auth wall)", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", OPERATOR_EMAIL);
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");

    const res = await authorizeWebViewer(demoDb, createDemoDataset(), {
      workspaceId: WS,
      projectId: PROJECT,
      requestedActorId: "agent_codex"
    });

    expect(res.source).toBe("demo");
    expect(res.actorId).toBe("agent_codex");
  });

  it("inherits through withWebMutationAuth — the write wrapper cannot skip the gate", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", OPERATOR_EMAIL);

    await expect(
      withWebMutationAuth(supabaseDb(MEMBER), createDemoDataset(), { workspaceId: WS, projectId: PROJECT })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 403, message: CLOSED_BETA_DENIAL });
  });

  it("admits an allowlisted write-capable member through withWebMutationAuth while closed", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", OPERATOR_EMAIL);

    const res = await withWebMutationAuth(
      supabaseDb({ id: "user_avenox", email: OPERATOR_EMAIL }),
      createDemoDataset(),
      { workspaceId: WS, projectId: PROJECT }
    );

    expect(isWriteCapableRole(res.viewer.role)).toBe(true);
  });

  it("costs no extra GoTrue round-trip — the identity lookup reuses the memoized verification", async () => {
    // getVerifiedUser memoizes per client, so reading the email for the allowlist must not add a
    // second /user hop to every governed request while closed.
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", OPERATOR_EMAIL);
    const getUser = vi.fn(async () => ({
      data: { user: { id: "user_avenox", email: OPERATOR_EMAIL, user_metadata: {} } },
      error: null
    }));
    const db = {
      kind: "supabase",
      url: "https://example.supabase.co",
      client: { auth: { getUser } }
    } as unknown as DbClient;

    await authorizeWebViewer(db, createDemoDataset(), { workspaceId: WS, projectId: PROJECT });

    expect(getUser).toHaveBeenCalledTimes(1);
  });

  it("keeps the seat gate ahead of nothing: an allowlisted READ-ONLY seat is still refused a write", async () => {
    // Allowlisting is a launch gate, not a promotion. user_reader is a viewer member.
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", OPERATOR_EMAIL);

    await expect(
      withWebMutationAuth(
        supabaseDb({ id: "user_reader", email: OPERATOR_EMAIL }),
        createDemoDataset(),
        { workspaceId: WS, projectId: PROJECT }
      )
    ).rejects.toMatchObject({ status: 403, message: /write-capable role/i });
  });
});
