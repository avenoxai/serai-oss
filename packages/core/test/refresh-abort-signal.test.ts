import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { resolveSessionStartHubAdoptionWindowAuthorityCounts } from "../src/harness.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

const TEST_SERVICE_KEY = "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx";

function makeRefreshStore(options: {
  waitForTable?: string;
  waitForTables?: string[];
  abortOnResolve?: { table: string; controller: AbortController };
} = {}) {
  const seed = createDemoDataset();
  const workspace = seed.workspaces[0]!;
  const project = seed.projects[0]!;
  const projectRef = "00000000-0000-4000-8000-000000000001";
  let reads = 0;
  const readsByTable = new Map<string, number>();
  const scopeReadsByTable = new Map<string, number>();
  const signalsByTable = new Map<string, AbortSignal[]>();
  const abortedTables: string[] = [];

  const client = {
    from(table: string) {
      reads += 1;
      readsByTable.set(table, (readsByTable.get(table) ?? 0) + 1);
      let maybeSingle = false;
      let signal: AbortSignal | undefined;
      const base: Record<PropertyKey, unknown> = {
        maybeSingle: () => {
          maybeSingle = true;
          scopeReadsByTable.set(table, (scopeReadsByTable.get(table) ?? 0) + 1);
          return proxy;
        },
        abortSignal: (nextSignal: AbortSignal) => {
          signal = nextSignal;
          const signals = signalsByTable.get(table) ?? [];
          signals.push(nextSignal);
          signalsByTable.set(table, signals);
          return proxy;
        },
        then: (
          onFulfilled: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => {
          if (maybeSingle) {
            const row = table === "workspaces"
              ? { id: workspace.id, owner_id: workspace.ownerId, slug: workspace.slug }
              : table === "projects"
                ? { id: project.id, owner_id: project.ownerId, slug: project.slug }
                : null;
            if (table === options.waitForTable) {
              return new Promise((resolve) => {
                const settleAborted = () => resolve({ data: null, error: { message: "aborted by test signal" } });
                if (signal?.aborted) settleAborted();
                else signal?.addEventListener("abort", settleAborted, { once: true });
              }).then(onFulfilled, onRejected);
            }
            if (table === options.abortOnResolve?.table) {
              options.abortOnResolve.controller.abort();
            }
            return Promise.resolve({ data: row, error: null }).then(onFulfilled, onRejected);
          }
          if (table !== options.waitForTable && !options.waitForTables?.includes(table)) {
            return Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
          }
          return new Promise((resolve) => {
            const settleAborted = () => {
              abortedTables.push(table);
              resolve({ data: null, error: { message: "aborted by test signal" } });
            };
            if (signal?.aborted) settleAborted();
            else signal?.addEventListener("abort", settleAborted, { once: true });
          }).then(onFulfilled, onRejected);
        }
      };
      const proxy = new Proxy(base, {
        get(target, property, receiver) {
          if (property in target) return Reflect.get(target, property, receiver);
          return () => proxy;
        }
      });
      return proxy;
    }
  } as unknown as SupabaseClient;

  return {
    store: new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: TEST_SERVICE_KEY,
      client
    }),
    workspace,
    project,
    projectRef,
    reads: () => reads,
    readsFor: (table: string) => readsByTable.get(table) ?? 0,
    scopeReadsFor: (table: string) => scopeReadsByTable.get(table) ?? 0,
    abortedTables,
    signalFor: (table: string) => signalsByTable.get(table)?.at(-1)
  };
}

describe("SupabaseHubStore refresh AbortSignal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("rejects a pre-aborted refresh before issuing any reads", async () => {
    const { store, reads } = makeRefreshStore();
    const controller = new AbortController();
    controller.abort();

    await expect(store.refresh({}, { sections: ["documents"], signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError", code: "hydration_aborted" });
    expect(reads()).toBe(0);
  });

  it("aborts a mid-fan-out refresh without assigning dataset fields", async () => {
    const { store } = makeRefreshStore({ waitForTable: "documents" });
    const before = structuredClone(store.snapshot());
    const controller = new AbortController();
    const pending = store.refresh({}, { sections: ["documents"], signal: controller.signal });

    await vi.waitFor(() => {
      expect(store.readCount).toBeGreaterThan(2);
    });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError", code: "hydration_aborted" });
    expect(store.snapshot()).toEqual(before);
  });

  it("ignores a caller abort after the refresh has settled", async () => {
    const { store } = makeRefreshStore();
    const controller = new AbortController();

    await expect(store.refresh({}, { sections: ["documents"], signal: controller.signal }))
      .resolves.toBe(store.snapshot());
    const after = structuredClone(store.snapshot());
    controller.abort();

    expect(store.snapshot()).toEqual(after);
  });

  it("removes the fallback caller abort listener after settle", async () => {
    const originalAny = AbortSignal.any;
    Object.defineProperty(AbortSignal, "any", { configurable: true, value: undefined });
    try {
      const { store } = makeRefreshStore();
      const controller = new AbortController();
      const addListener = vi.spyOn(controller.signal, "addEventListener");
      const removeListener = vi.spyOn(controller.signal, "removeEventListener");

      await store.refresh({}, { sections: [], signal: controller.signal });

      expect(addListener).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
      expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
    } finally {
      Object.defineProperty(AbortSignal, "any", { configurable: true, value: originalAny });
    }
  });

  describe("cold scope lookup cancellation", () => {
    it.each(["workspaces", "projects"])(
      "aborts a pending %s lookup without retrying it",
      async (table) => {
        vi.stubEnv("SERAI_SCOPE_CACHE_TTL_MS", "0");
        const fixture = makeRefreshStore({ waitForTable: table });
        const controller = new AbortController();
        const pending = fixture.store.prepareRefresh(
          { workspaceId: fixture.workspace.id, projectId: fixture.projectRef },
          { sections: ["documents"], signal: controller.signal }
        );

        await vi.waitFor(() => {
          expect(fixture.signalFor(table)).toBeDefined();
        });
        controller.abort();

        const observed = await Promise.race([
          pending.then(
            () => ({ outcome: "resolved" as const }),
            (error: unknown) => ({ outcome: "rejected" as const, error })
          ),
          new Promise<{ outcome: "pending" }>((resolve) => {
            setTimeout(() => resolve({ outcome: "pending" }), 100);
          })
        ]);

        expect(observed).toMatchObject({
          outcome: "rejected",
          error: {
            name: "AbortError",
            code: "hydration_aborted",
            message: expect.stringMatching(/^Supabase hydration was aborted$/)
          }
        });
        expect(fixture.signalFor(table)?.aborted).toBe(true);
        expect(fixture.scopeReadsFor(table)).toBe(1);
        expect(fixture.readsFor("documents")).toBe(0);
      }
    );

    it("rejects when the caller aborts as the workspace lookup resolves", async () => {
      vi.stubEnv("SERAI_SCOPE_CACHE_TTL_MS", "0");
      const controller = new AbortController();
      const fixture = makeRefreshStore({
        abortOnResolve: { table: "workspaces", controller }
      });

      await expect(fixture.store.prepareRefresh(
        { workspaceId: fixture.workspace.id },
        { sections: ["documents"], signal: controller.signal }
      )).rejects.toMatchObject({
        name: "AbortError",
        code: "hydration_aborted",
        message: expect.stringMatching(/^Supabase hydration was aborted$/)
      });

      expect(fixture.readsFor("workspaces")).toBe(1);
      expect(fixture.reads()).toBe(1);
    });

    it("uses the scope cache without adding workspace or project reads", async () => {
      vi.stubEnv("SERAI_SCOPE_CACHE_TTL_MS", "30000");
      const fixture = makeRefreshStore();
      const input = { workspaceId: fixture.workspace.id, projectId: fixture.projectRef };
      await fixture.store.prepareRefresh(input, { sections: ["documents"] });
      const scopeReads = {
        workspaces: fixture.scopeReadsFor("workspaces"),
        projects: fixture.scopeReadsFor("projects")
      };
      const controller = new AbortController();

      await expect(fixture.store.prepareRefresh(
        input,
        { sections: ["documents"], signal: controller.signal }
      )).resolves.toMatchObject({ scopeKey: `${fixture.workspace.id}|${fixture.project.id}` });

      expect(fixture.scopeReadsFor("workspaces")).toBe(scopeReads.workspaces);
      expect(fixture.scopeReadsFor("projects")).toBe(scopeReads.projects);
    });

    it("keeps an unsignaled cold lookup on its keyed timeout only", async () => {
      vi.stubEnv("SERAI_SCOPE_CACHE_TTL_MS", "30000");
      const fixture = makeRefreshStore();
      const unrelated = new AbortController();

      await fixture.store.prepareRefresh(
        { workspaceId: fixture.workspace.id },
        { sections: ["documents"] }
      );

      expect(fixture.signalFor("workspaces")).toBeDefined();
      expect(fixture.signalFor("workspaces")).not.toBe(unrelated.signal);
      expect(fixture.signalFor("workspaces")?.aborted).toBe(false);
      expect(fixture.scopeReadsFor("workspaces")).toBe(1);
    });
  });
});

describe("adoption ledger count deadline cancellation", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    { waitForTables: ["hook_events"] },
    { waitForTables: ["tool_call_receipts"] },
    { waitForTables: ["hook_events", "tool_call_receipts"] }
  ])("cancels outstanding ledger reads at the 400 ms deadline ($waitForTables)", async ({ waitForTables }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T12:00:00.000Z"));
    const fixture = makeRefreshStore({ waitForTables });
    const pending = resolveSessionStartHubAdoptionWindowAuthorityCounts(fixture.store, {
      workspaceId: fixture.workspace.id,
      projectId: fixture.project.id
    }, { timeoutMs: 400 });

    await vi.advanceTimersByTimeAsync(399);
    expect(fixture.readsFor("hook_events")).toBe(1);
    expect(fixture.readsFor("tool_call_receipts")).toBe(1);
    expect(fixture.abortedTables).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeUndefined();
    for (const table of ["hook_events", "tool_call_receipts"]) {
      expect(fixture.signalFor(table)?.aborted).toBe(true);
      // postgrest-js retries GET rejections unless the reason is named AbortError.
      expect(fixture.signalFor(table)?.reason).toMatchObject({ name: "AbortError" });
      expect(fixture.readsFor(table)).toBe(1);
    }
    expect(fixture.abortedTables.sort()).toEqual([...waitForTables].sort());
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the deadline after successful counts without aborting their signal", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T12:00:00.000Z"));
    const fixture = makeRefreshStore();
    await expect(resolveSessionStartHubAdoptionWindowAuthorityCounts(fixture.store, {
      workspaceId: fixture.workspace.id
    })).resolves.toEqual({ hookEvents: 0, toolCallReceipts: 0 });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(800);
    expect(fixture.signalFor("hook_events")?.aborted).toBe(false);
    expect(fixture.signalFor("tool_call_receipts")?.aborted).toBe(false);
  });

  // The deadline cancels the read it stopped waiting for, so a store that honours the signal
  // rejects AFTER the fallback was already returned. The race stays subscribed to the read, which
  // is what keeps that late rejection handled; this pins it against a rewrite that drops the race.
  it.each([
    ["rejects when its signal is aborted", (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })],
    ["fails on its own after the deadline", () => new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error("late ledger failure")), 20);
    })]
  ])("returns the fallback without an unhandled rejection when the read %s", async (_label, read) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      let settled = false;
      const store = {
        countLedgerWindow: (query: { signal: AbortSignal }) => read(query.signal).finally(() => { settled = true; })
      };
      await expect(resolveSessionStartHubAdoptionWindowAuthorityCounts(store, {
        workspaceId: "ws_demo"
      }, { timeoutMs: 5, now: "2026-08-01T12:00:00.000Z" })).resolves.toBeUndefined();
      // Real timers on purpose: unhandledRejection is raised by the runtime after a full turn.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(settled).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("still returns the fallback when the read rejects before the deadline", async () => {
    await expect(resolveSessionStartHubAdoptionWindowAuthorityCounts({
      countLedgerWindow: async () => { throw new Error("ledger unavailable"); }
    }, { workspaceId: "ws_demo" }, { timeoutMs: 400, now: "2026-08-01T12:00:00.000Z" })).resolves.toBeUndefined();
  });
});
