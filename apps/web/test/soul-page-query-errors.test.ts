import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DbClient } from "../lib/db";
import { getSoulDashboard } from "../lib/dao/soul-page";

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  resolveWebScope: vi.fn()
}));

vi.mock("../lib/request-context", () => ({ getRequestDbClient: mocks.getRequestDbClient }));
vi.mock("../lib/scope-resolver", async () => ({
  ...await vi.importActual<typeof import("../lib/scope-resolver")>("../lib/scope-resolver"),
  resolveWebScope: mocks.resolveWebScope
}));

type Failure = "profiles" | "events" | "profile-count" | "active-count" | "event-count";

function failingSoulClient(failure: Failure): DbClient {
  class Query {
    private isCount = false;
    private isActive = false;

    constructor(private readonly table: string) {}
    select(_columns: string, options?: { count?: string; head?: boolean }) {
      this.isCount = options?.head === true;
      return this;
    }
    eq(column: string, value: unknown) {
      if (column === "status" && value === "active") this.isActive = true;
      return this;
    }
    or() { return this; }
    order() { return this; }
    limit() { return this; }
    then(resolve: (result: { data: unknown[] | null; count: number | null; error: Error | null }) => unknown) {
      const query = this.table === "soul_events"
        ? (this.isCount ? "event-count" : "events")
        : this.isCount ? (this.isActive ? "active-count" : "profile-count") : "profiles";
      const error = query === failure ? new Error(`${query} unavailable`) : null;
      return Promise.resolve({ data: error ? null : [], count: error ? null : 0, error }).then(resolve);
    }
  }

  return {
    from: (table: string) => new Query(table)
  } as unknown as DbClient;
}

describe("Soul dashboard query failures", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveWebScope.mockResolvedValue({
      source: "supabase",
      workspaceId: "ws_fixture",
      projectId: undefined,
      ownerId: "user_fixture"
    });
  });

  it.each<Failure>(["profiles", "events", "profile-count", "active-count", "event-count"])(
    "returns an error when the %s query fails",
    async (failure) => {
      mocks.getRequestDbClient.mockResolvedValue({ kind: "supabase", client: failingSoulClient(failure) });

      const result = await getSoulDashboard();

      expect(result).toEqual({ kind: "error", message: "Could not load the Soul dashboard." });
    }
  );
});
