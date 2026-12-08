import { vi } from "vitest";
import { createDemoDataset, type HubDataset, type SeatRole } from "@serai/core";
import type { DbClient } from "../../lib/db";

// Shared fixtures for role-matrix suites that must exercise the REAL web authorization wall
// (`authorizeWebViewer` / `withWebMutationAuth`) instead of stubbing it.
//
// The wall's supabase branch does exactly two things: it verifies the session owner via
// `auth.getUser()`, then resolves that OWNER id against the seats of the CURRENT principal
// dataset with `resolveResourceViewerByOwner`. That dataset comes from the wall's own
// request-owned `loadRuntimeStore` read, not the caller's (possibly cached) content snapshot,
// so a suite seats it through that seam. A matrix only needs two honest inputs — a
// Supabase-shaped client whose verified user is the seat holder, and a dataset that actually
// carries the seat. Nothing here touches actor-auth, so deleting a route's wall turns the
// denial cases red.

export const DEMO_WORKSPACE_ID = "ws_demo";
export const DEMO_PROJECT_ID = "proj_serai";
// `normalizeWorkspaceReference`/`normalizeProjectReference` map the demo ids onto these slugs
// before the scope resolver queries Supabase, so the fake tables must be keyed by slug.
export const DEMO_WORKSPACE_SLUG = "northwind";
export const DEMO_PROJECT_SLUG = "serai";

/**
 * Session OWNER ids (auth.getUser().id), not actor ids. `user_avenox`, `user_ayse` and
 * `user_reader` are real `createDemoDataset()` seats (owner / editor / viewer); the admin and
 * operator seats do not exist in the fixture, so {@link seatedDataset} adds them.
 */
export const SEAT_OWNER_IDS = {
  owner: "user_avenox",
  admin: "user_admin_seat",
  editor: "user_ayse",
  operator: "user_operator_seat",
  viewer: "user_reader"
} as const satisfies Record<SeatRole, string>;

/** Authenticated, but holds no seat in ws_demo — the 403 "no access" arm of every matrix. */
export const NON_MEMBER_OWNER_ID = "user_ghost_not_a_member";

export interface SeatSpec {
  id: string;
  workspaceId?: string;
  userId: string;
  role: SeatRole;
}

/**
 * A fresh demo dataset whose ws_demo seat table covers every SeatRole, plus any extra seats a
 * suite needs (e.g. an owner seat in a live-UUID workspace). Rows are cloned from the fixture's
 * own member shape so a schema change to WorkspaceMember cannot leave a hand-rolled literal
 * behind.
 */
export function seatedDataset(extraSeats: SeatSpec[] = []): HubDataset {
  const dataset = createDemoDataset();
  const template = dataset.members.find((member) => member.workspaceId === DEMO_WORKSPACE_ID);
  if (!template) {
    throw new Error("createDemoDataset() no longer seeds ws_demo members; seat matrices need them.");
  }
  const seat = (spec: SeatSpec) => ({
    ...template,
    id: spec.id,
    workspaceId: spec.workspaceId ?? DEMO_WORKSPACE_ID,
    userId: spec.userId,
    role: spec.role,
    status: "active" as const
  });
  dataset.members = [
    ...dataset.members,
    seat({ id: "member_admin_seat", userId: SEAT_OWNER_IDS.admin, role: "admin" }),
    seat({ id: "member_operator_seat", userId: SEAT_OWNER_IDS.operator, role: "operator" }),
    ...extraSeats.map(seat)
  ];
  return dataset;
}

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;

function queryBuilder(rows: Row[]) {
  const filters: Filter[] = [];
  let limitCount: number | undefined;
  const execute = () => {
    let data = rows.filter((row) => filters.every((filter) => filter(row)));
    if (limitCount !== undefined) data = data.slice(0, limitCount);
    return { data, error: null as null };
  };
  const chain: Record<string, unknown> = {
    select: () => chain,
    eq(column: string, value: unknown) {
      filters.push((row) => row[column] === value);
      return chain;
    },
    in(column: string, values: unknown[]) {
      filters.push((row) => values.includes(row[column]));
      return chain;
    },
    is(column: string, value: unknown) {
      filters.push((row) => (row[column] ?? null) === value);
      return chain;
    },
    order: () => chain,
    limit(count: number) {
      limitCount = count;
      return chain;
    },
    async maybeSingle() {
      const result = execute();
      return { data: result.data[0] ?? null, error: result.error };
    },
    async single() {
      const result = execute();
      return { data: result.data[0] ?? null, error: result.error };
    },
    then(onFulfilled: (value: { data: Row[]; error: null }) => unknown) {
      return Promise.resolve(execute()).then(onFulfilled);
    }
  };
  return chain;
}

export interface SeatSession {
  /** Drop-in for a `getDbClient` / `getRequestDbClient` spy. */
  db: DbClient;
  client: unknown;
  from: ReturnType<typeof vi.fn>;
  rpc: ReturnType<typeof vi.fn>;
  getUser: ReturnType<typeof vi.fn>;
}

/**
 * A live-looking Supabase DbClient whose verified session owner is `ownerId` (or nobody when
 * null). The workspaces/projects tables carry just enough for the real scope resolver to
 * resolve ws_demo / proj_serai, so route suites keep `requireWebScope` real too.
 */
export function seatSessionClient(options: {
  ownerId: string | null;
  email?: string;
  tables?: Record<string, Row[]>;
  rpc?: ReturnType<typeof vi.fn>;
}): SeatSession {
  const tables: Record<string, Row[]> = {
    workspaces: [
      {
        id: DEMO_WORKSPACE_ID,
        owner_id: SEAT_OWNER_IDS.owner,
        slug: DEMO_WORKSPACE_SLUG,
        name: "Northwind",
        created_at: "2026-05-17T12:00:00.000Z"
      }
    ],
    projects: [
      {
        id: DEMO_PROJECT_ID,
        workspace_id: DEMO_WORKSPACE_ID,
        owner_id: SEAT_OWNER_IDS.owner,
        slug: DEMO_PROJECT_SLUG,
        name: "Serai Agent Hub",
        created_at: "2026-05-17T12:00:00.000Z"
      }
    ],
    workspace_members: [],
    seat_templates: [],
    ...options.tables
  };
  const rpc = options.rpc ?? vi.fn();
  const from = vi.fn((table: string) => queryBuilder(tables[table] ?? []));
  const getUser = vi.fn(async () =>
    options.ownerId === null
      ? { data: { user: null }, error: { message: "no session" } }
      : {
        data: {
          user: {
            id: options.ownerId,
            email: options.email ?? `${options.ownerId}@example.invalid`,
            user_metadata: {}
          }
        },
        error: null
      }
  );
  const client = { auth: { getUser }, rpc, from };
  return {
    db: { kind: "supabase", url: "https://example.supabase.co", client } as unknown as DbClient,
    client,
    from,
    rpc,
    getUser
  };
}
