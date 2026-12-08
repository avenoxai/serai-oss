import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import { hubKeys } from "../../lib/query/keys";
import { HUB_SYNC_EVENT, SYNC_INVALIDATE_DEBOUNCE_MS, SYNC_INVALIDATION_MAP, hubSyncChannelName } from "../../lib/sync/sync-map";
import {
  createHubSyncInvalidator,
  hubWorkspaceQueryPrefix,
  queryKeyMatchesWorkspaceDashboardDomain,
  subscribeHubSync,
  type HubSyncBroadcastMessage,
  type HubSyncChannel,
  type HubSyncClient,
  type HubSyncStatus
} from "../../lib/sync/use-hub-sync";

type InvalidateCall = {
  queryKey?: readonly unknown[];
  predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
};

function createQueryClientStub() {
  const invalidateQueries = vi.fn(async (_filters?: unknown) => undefined);
  return {
    client: { invalidateQueries } as unknown as Pick<QueryClient, "invalidateQueries">,
    invalidateQueries
  };
}

function invalidateFilters(invalidateQueries: ReturnType<typeof createQueryClientStub>["invalidateQueries"]): InvalidateCall[] {
  return invalidateQueries.mock.calls.map(([filters]) => (filters ?? {}) as InvalidateCall);
}

class FakeChannel implements HubSyncChannel {
  readonly onCalls: Array<{ eventType: string; filter: { event: string } }> = [];
  private broadcastHandler: ((message: HubSyncBroadcastMessage) => void) | null = null;
  private statusHandler: ((status: string) => void) | null = null;

  on(eventType: "broadcast", filter: { event: string }, callback: (message: HubSyncBroadcastMessage) => void): HubSyncChannel {
    this.onCalls.push({ eventType, filter });
    this.broadcastHandler = callback;
    return this;
  }

  subscribe(callback: (status: string) => void): HubSyncChannel {
    this.statusHandler = callback;
    return this;
  }

  emit(payload: unknown): void {
    this.broadcastHandler?.({ payload });
  }

  status(status: string): void {
    this.statusHandler?.(status);
  }
}

function createClientStub() {
  const channel = new FakeChannel();
  const channelSpy = vi.fn((_name: string, _options: { config: { private: true } }) => channel);
  const removeChannel = vi.fn();
  const client: HubSyncClient = {
    channel: channelSpy,
    removeChannel
  };
  return { client, channel, channelSpy, removeChannel };
}

describe("queryKeyMatchesWorkspaceDashboardDomain", () => {
  it("matches base and parameterized dashboard keys for every project in a workspace", () => {
    expect(
      queryKeyMatchesWorkspaceDashboardDomain(hubKeys.dashboard({ workspaceId: "ws-1" }, "receipts"), "ws-1", "receipts")
    ).toBe(true);
    expect(
      queryKeyMatchesWorkspaceDashboardDomain(
        hubKeys.dashboardWith({ workspaceId: "ws-1", projectId: "proj-1" }, "receipts", { page: 2 }),
        "ws-1",
        "receipts"
      )
    ).toBe(true);
  });

  it("rejects other workspaces, domains, and shell keys", () => {
    expect(
      queryKeyMatchesWorkspaceDashboardDomain(hubKeys.dashboard({ workspaceId: "ws-2" }, "receipts"), "ws-1", "receipts")
    ).toBe(false);
    expect(
      queryKeyMatchesWorkspaceDashboardDomain(hubKeys.dashboard({ workspaceId: "ws-1" }, "agents"), "ws-1", "receipts")
    ).toBe(false);
    expect(queryKeyMatchesWorkspaceDashboardDomain(hubKeys.shell(), "ws-1", "receipts")).toBe(false);
  });
});

describe("createHubSyncInvalidator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces table-domain invalidations per domain", () => {
    const { client, invalidateQueries } = createQueryClientStub();
    const invalidator = createHubSyncInvalidator(client, "ws-1");

    invalidator.handlePayload({ table: "tool_call_receipts" });
    invalidator.handlePayload({ table: "tool_call_receipts" });
    vi.advanceTimersByTime(SYNC_INVALIDATE_DEBOUNCE_MS - 1);
    expect(invalidateQueries).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    // One invalidation per domain the table maps to — pin the real invariant, not a literal that
    // rots when a table gains/loses a domain (tool_call_receipts now also feeds the health card).
    expect(invalidateQueries).toHaveBeenCalledTimes((SYNC_INVALIDATION_MAP.tool_call_receipts ?? []).length);
    const calls = invalidateFilters(invalidateQueries);
    expect(
      calls.some((filters) =>
        filters.predicate?.({ queryKey: hubKeys.dashboard({ workspaceId: "ws-1", projectId: "proj-1" }, "receipts") })
      )
    ).toBe(true);
    expect(
      calls.some((filters) =>
        filters.predicate?.({ queryKey: hubKeys.dashboard({ workspaceId: "ws-2", projectId: "proj-1" }, "receipts") })
      )
    ).toBe(false);
  });

  it("also invalidates the shell key for shell tables", () => {
    const { client, invalidateQueries } = createQueryClientStub();
    const invalidator = createHubSyncInvalidator(client, "ws-1");

    invalidator.handlePayload({ table: "projects" });
    vi.advanceTimersByTime(SYNC_INVALIDATE_DEBOUNCE_MS);

    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: hubKeys.shell() });
    expect(
      invalidateFilters(invalidateQueries).some((filters) =>
        filters.predicate?.({ queryKey: hubKeys.dashboard({ workspaceId: "ws-1" }, "projects") })
      )
    ).toBe(true);
  });

  it("ignores malformed or unmapped payloads", () => {
    const { client, invalidateQueries } = createQueryClientStub();
    const invalidator = createHubSyncInvalidator(client, "ws-1");

    invalidator.handlePayload(null);
    invalidator.handlePayload({ table: "" });
    invalidator.handlePayload({ table: "not_a_hub_table" });
    vi.advanceTimersByTime(SYNC_INVALIDATE_DEBOUNCE_MS);

    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it("can cancel pending timers on unsubscribe", () => {
    const { client, invalidateQueries } = createQueryClientStub();
    const invalidator = createHubSyncInvalidator(client, "ws-1");

    invalidator.handlePayload({ table: "tool_call_receipts" });
    invalidator.cancel();
    vi.advanceTimersByTime(SYNC_INVALIDATE_DEBOUNCE_MS);

    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it("invalidates the whole workspace prefix for catch-up", () => {
    const { client, invalidateQueries } = createQueryClientStub();
    const invalidator = createHubSyncInvalidator(client, "ws-1");

    invalidator.catchUp();

    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: hubWorkspaceQueryPrefix("ws-1") });
  });
});

describe("subscribeHubSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("subscribes to one private workspace channel and reports lifecycle status", () => {
    const { client } = createQueryClientStub();
    const supabase = createClientStub();
    const statuses: HubSyncStatus[] = [];
    const cleanup = subscribeHubSync({
      client: supabase.client,
      queryClient: client,
      workspaceId: "ws-1",
      onStatus: (status) => statuses.push(status)
    });

    expect(supabase.channelSpy).toHaveBeenCalledWith(hubSyncChannelName("ws-1"), { config: { private: true } });
    expect(supabase.channel.onCalls).toEqual([{ eventType: "broadcast", filter: { event: HUB_SYNC_EVENT } }]);

    supabase.channel.status("SUBSCRIBED");
    supabase.channel.status("CHANNEL_ERROR");
    expect(statuses).toEqual(["degraded", "live", "degraded"]);

    cleanup();
    expect(supabase.removeChannel).toHaveBeenCalledWith(supabase.channel);
  });

  it("invalidates catch-up on each subscribe after a degraded gap", () => {
    const { client, invalidateQueries } = createQueryClientStub();
    const supabase = createClientStub();
    subscribeHubSync({
      client: supabase.client,
      queryClient: client,
      workspaceId: "ws-1",
      onStatus: () => undefined
    });

    supabase.channel.status("SUBSCRIBED");
    supabase.channel.status("TIMED_OUT");
    supabase.channel.status("SUBSCRIBED");

    expect(invalidateQueries).toHaveBeenCalledTimes(2);
    expect(invalidateQueries).toHaveBeenNthCalledWith(1, { queryKey: hubWorkspaceQueryPrefix("ws-1") });
    expect(invalidateQueries).toHaveBeenNthCalledWith(2, { queryKey: hubWorkspaceQueryPrefix("ws-1") });
  });

  it("maps broadcast payload tables to debounced dashboard invalidations", () => {
    const { client, invalidateQueries } = createQueryClientStub();
    const supabase = createClientStub();
    subscribeHubSync({
      client: supabase.client,
      queryClient: client,
      workspaceId: "ws-1",
      onStatus: () => undefined
    });

    supabase.channel.emit({ table: "approval_requests" });
    expect(invalidateQueries).not.toHaveBeenCalled();
    vi.advanceTimersByTime(SYNC_INVALIDATE_DEBOUNCE_MS);

    expect(invalidateQueries).toHaveBeenCalledTimes(4);
    expect(
      invalidateFilters(invalidateQueries).some((filters) =>
        filters.predicate?.({ queryKey: hubKeys.dashboard({ workspaceId: "ws-1" }, "approvals") })
      )
    ).toBe(true);
    expect(
      invalidateFilters(invalidateQueries).some((filters) =>
        filters.predicate?.({ queryKey: hubKeys.dashboard({ workspaceId: "ws-1" }, "lifecycle") })
      )
    ).toBe(true);
  });
});
