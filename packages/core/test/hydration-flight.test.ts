import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { snapshotProcessFacetFreshnessTelemetry } from "../src/supabase/facet-freshness.js";
import {
  HydrationFlightRegistry,
  hydrationFlightPolicyKey
} from "../src/supabase/hydration-flight.js";
import {
  StoreHydrationError,
  retryTransientHydration
} from "../src/store/hydration.js";
import { SupabaseHubStore, type SupabaseRefreshOptions } from "../src/supabase-store.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function controlledDocumentHydration(
  failDocuments: boolean,
  waitForTable = "documents",
  waitForPointReads = false
) {
  const seed = createDemoDataset();
  const workspace = seed.workspaces[0]!;
  const project = seed.projects[0]!;
  const documents = deferred<void>();
  let documentReads = 0;
  const client = {
    from(table: string) {
      let maybeSingle = false;
      const base: Record<PropertyKey, unknown> = {
        maybeSingle: () => {
          maybeSingle = true;
          return proxy;
        },
        then: async (
          onFulfilled: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => {
          try {
            if (table === waitForTable && (!maybeSingle || waitForPointReads)) {
              documentReads += 1;
              await documents.promise;
              if (failDocuments) {
                return onFulfilled({
                  data: null,
                  error: { message: "synthetic transient document timeout" }
                });
              }
            }
            const data = maybeSingle
              ? table === "workspaces"
                ? { id: workspace.id, owner_id: workspace.ownerId, slug: workspace.slug }
                : table === "projects"
                  ? { id: project.id, owner_id: project.ownerId, slug: project.slug }
                  : null
              : [];
            return onFulfilled({ data, error: null });
          } catch (error) {
            return onRejected?.(error);
          }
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
  const store = new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "test-service-role-key",
    client
  });
  return {
    store,
    releaseDocuments: () => documents.resolve(),
    documentReads: () => documentReads
  };
}

async function runConcurrentDocumentPolicies(
  order: readonly [string, string],
  policies: Record<string, SupabaseRefreshOptions>,
  failDocuments: boolean
): Promise<Record<string, PromiseSettledResult<Awaited<ReturnType<SupabaseHubStore["prepareRefresh"]>>>>> {
  const controlled = controlledDocumentHydration(failDocuments);
  const started: Array<readonly [string, ReturnType<SupabaseHubStore["prepareRefresh"]>]> = [];
  started.push([order[0], controlled.store.prepareRefresh({}, policies[order[0]])]);
  await vi.waitFor(() => expect(controlled.documentReads()).toBe(1));
  started.push([order[1], controlled.store.prepareRefresh({}, policies[order[1]])]);

  let partitionFailure: unknown;
  try {
    await vi.waitFor(() => expect(controlled.documentReads()).toBe(2));
  } catch (error) {
    partitionFailure = error;
  } finally {
    controlled.releaseDocuments();
  }
  const settled = await Promise.allSettled(started.map(([, promise]) => promise));
  if (partitionFailure) throw partitionFailure;
  return Object.fromEntries(started.map(([name], index) => [name, settled[index]!])) as Record<
    string,
    PromiseSettledResult<Awaited<ReturnType<SupabaseHubStore["prepareRefresh"]>>>
  >;
}

describe("HydrationFlightRegistry", () => {
  it("separates a kernel flight that skips sessions from one that reads them", () => {
    const base = { sections: ["kernel"] as SupabaseRefreshOptions["sections"] };
    expect(hydrationFlightPolicyKey(base, false))
      .not.toBe(hydrationFlightPolicyKey({ ...base, skipSessionWindow: true }, false));
  });

  it("joins five callers onto one open flight", async () => {
    const registry = new HydrationFlightRegistry();
    const shared = deferred<string>();
    const start = vi.fn(() => shared.promise);

    const callers = Array.from({ length: 5 }, () => registry.run("scope|documents", {}, start));
    expect(start).toHaveBeenCalledTimes(1);
    expect(registry.inFlight()).toBe(1);

    shared.resolve("hydrated");
    await expect(Promise.all(callers)).resolves.toEqual(Array(5).fill("hydrated"));
    expect(registry.inFlight()).toBe(0);
  });

  it("single-flights concurrent SupabaseHubStore.prepareRefresh calls by scope and facets", async () => {
    const seed = createDemoDataset();
    const workspace = seed.workspaces[0]!;
    const project = seed.projects[0]!;
    const documents = deferred<void>();
    const reads = new Map<string, number>();
    const client = {
      from(table: string) {
        reads.set(table, (reads.get(table) ?? 0) + 1);
        let maybeSingle = false;
        const base: Record<PropertyKey, unknown> = {
          maybeSingle: () => {
            maybeSingle = true;
            return proxy;
          },
          then: async (
            onFulfilled: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) => {
            try {
              if (table === "documents" && !maybeSingle) await documents.promise;
              const data = maybeSingle
                ? table === "workspaces"
                  ? { id: workspace.id, owner_id: workspace.ownerId, slug: workspace.slug }
                  : table === "projects"
                    ? { id: project.id, owner_id: project.ownerId, slug: project.slug }
                    : null
                : [];
              return onFulfilled({ data, error: null });
            } catch (error) {
              return onRejected?.(error);
            }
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
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "test-service-role-key",
      client
    });

    const preparations = Array.from({ length: 5 }, () =>
      store.prepareRefresh({}, { sections: ["documents"] })
    );
    await vi.waitFor(() => expect(reads.get("documents")).toBe(1));
    documents.resolve();
    const handles = await Promise.all(preparations);

    expect(reads.get("documents")).toBe(1);
    expect(new Set(handles.map((handle) => handle.prepared))).toHaveLength(1);
  });

  it("partitions prepareRefresh flights by runId and sinceSequence", async () => {
    const seed = createDemoDataset();
    const workspace = seed.workspaces[0]!;
    const project = seed.projects[0]!;
    const runEvents = deferred<void>();
    const runEventFilters: Array<Array<[string, string, unknown]>> = [];
    const client = {
      from(table: string) {
        let maybeSingle = false;
        const filters: Array<[string, string, unknown]> = [];
        if (table === "run_events") runEventFilters.push(filters);
        const base: Record<PropertyKey, unknown> = {
          maybeSingle: () => {
            maybeSingle = true;
            return proxy;
          },
          eq: (column: string, value: unknown) => {
            filters.push(["eq", column, value]);
            return proxy;
          },
          gt: (column: string, value: unknown) => {
            filters.push(["gt", column, value]);
            return proxy;
          },
          then: async (
            onFulfilled: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) => {
            try {
              if (table === "run_events" && !maybeSingle) await runEvents.promise;
              const data = maybeSingle
                ? table === "workspaces"
                  ? { id: workspace.id, owner_id: workspace.ownerId, slug: workspace.slug }
                  : table === "projects"
                    ? { id: project.id, owner_id: project.ownerId, slug: project.slug }
                    : null
                : [];
              return onFulfilled({ data, error: null });
            } catch (error) {
              return onRejected?.(error);
            }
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
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "test-service-role-key",
      client
    });

    const first = store.prepareRefresh(
      { runId: "run-a", sinceSequence: 10 },
      { sections: ["executionEvents"] }
    );
    await vi.waitFor(() => expect(runEventFilters).toHaveLength(1));
    const second = store.prepareRefresh(
      { runId: "run-b", sinceSequence: 20 },
      { sections: ["executionEvents"] }
    );

    try {
      await vi.waitFor(() => expect(runEventFilters).toHaveLength(2));
    } finally {
      runEvents.resolve();
    }
    const handles = await Promise.all([first, second]);

    expect(runEventFilters).toEqual(expect.arrayContaining([
      expect.arrayContaining([["eq", "run_id", "run-a"], ["gt", "sequence", 10]]),
      expect.arrayContaining([["eq", "run_id", "run-b"], ["gt", "sequence", 20]])
    ]));
    expect(new Set(handles.map((handle) => handle.prepared))).toHaveLength(2);
  });

  it.each([
    ["mutable", "stable"],
    ["stable", "mutable"]
  ] as const)("snapshots caller-owned refresh data when %s input starts first", async (firstName, secondName) => {
    const controlled = controlledDocumentHydration(false);
    const originalInput = () => ({ runId: "run-original", sinceSequence: 7 });
    const originalOptions = (): SupabaseRefreshOptions => ({
      sections: ["documents"],
      degradeOnError: false,
      requiredSections: ["documents"],
      transientRetry: { retries: 1, baseMs: 10, jitterMs: 0 },
      hydrationBudgetMs: 5_000,
      quietDegrade: true
    });
    const mutableInput = originalInput();
    const mutableOptions = originalOptions();
    const startMutable = () => {
      const pending = controlled.store.prepareRefresh(mutableInput, mutableOptions);
      mutableInput.runId = "run-mutated";
      mutableInput.sinceSequence = 99;
      mutableOptions.sections!.push("memory");
      mutableOptions.requiredSections!.splice(0);
      mutableOptions.degradeOnError = true;
      mutableOptions.transientRetry!.retries = 2;
      mutableOptions.transientRetry!.baseMs = 20;
      mutableOptions.transientRetry!.jitterMs = 5;
      mutableOptions.hydrationBudgetMs = 10_000;
      mutableOptions.quietDegrade = false;
      return pending;
    };
    const startStable = () => controlled.store.prepareRefresh(originalInput(), originalOptions());
    const started = {
      [firstName]: firstName === "mutable" ? startMutable() : startStable(),
      [secondName]: secondName === "mutable" ? startMutable() : startStable()
    } as Record<"mutable" | "stable", ReturnType<SupabaseHubStore["prepareRefresh"]>>;

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const readsBeforeRelease = controlled.documentReads();
    controlled.releaseDocuments();
    const [mutable, stable] = await Promise.all([started.mutable, started.stable]);

    expect(readsBeforeRelease).toBe(1);
    expect(mutable.prepared).toBe(stable.prepared);
    expect(mutable.plannedFacets).toContain("documents");
    expect(mutable.plannedFacets).not.toContain("memory");
  });

  it.each([
    ["negative then zero", -1, 0, 1],
    ["zero then negative", 0, -1, 1],
    ["NaN then negative infinity", Number.NaN, Number.NEGATIVE_INFINITY, 2],
    ["negative infinity then NaN", Number.NEGATIVE_INFINITY, Number.NaN, 2]
  ])("uses effective retry semantics for %s", async (_label, firstRetries, secondRetries, expectedStarts) => {
    const registry = new HydrationFlightRegistry();
    const shared = deferred<string>();
    const start = vi.fn(() => shared.promise);
    const policyKey = (retries: number) => hydrationFlightPolicyKey({
      transientRetry: { retries, baseMs: 10, jitterMs: 5 }
    }, false);

    const first = registry.run(policyKey(firstRetries), {}, start);
    const second = registry.run(policyKey(secondRetries), {}, start);
    expect(start).toHaveBeenCalledTimes(expectedStarts);

    shared.resolve("shared");
    await expect(Promise.all([first, second])).resolves.toEqual(["shared", "shared"]);
  });

  it.each([
    ["NaN", Number.NaN],
    ["positive infinity", Number.POSITIVE_INFINITY]
  ])("keeps %s retry execution unbounded until the operation succeeds", async (_label, retries) => {
    const timeout = Object.assign(new Error("synthetic hydration timeout"), { name: "TimeoutError" });
    let attempts = 0;

    const result = await retryTransientHydration(async () => {
      attempts += 1;
      if (attempts < 3) throw timeout;
      return "recovered";
    }, { retries, baseMs: 0, jitterMs: 0 });

    expect(result).toBe("recovered");
    expect(attempts).toBe(3);
  });

  it("executes negative-infinity retry policy as one attempt", async () => {
    const timeout = Object.assign(new Error("synthetic hydration timeout"), { name: "TimeoutError" });
    let attempts = 0;

    await expect(retryTransientHydration(async () => {
      attempts += 1;
      throw timeout;
    }, {
      retries: Number.NEGATIVE_INFINITY,
      baseMs: 10,
      jitterMs: 5
    })).rejects.toBe(timeout);
    expect(attempts).toBe(1);
  });

  it("uses normalized retry delay values during execution", async () => {
    vi.useFakeTimers();
    try {
      const timeout = Object.assign(new Error("synthetic hydration timeout"), { name: "TimeoutError" });
      let attempts = 0;
      const pending = retryTransientHydration(async () => {
        attempts += 1;
        if (attempts === 1) throw timeout;
        return "recovered";
      }, {
        retries: 1,
        baseMs: 10.9,
        jitterMs: Number.NaN
      });

      await Promise.resolve();
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(9);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);

      await expect(pending).resolves.toBe("recovered");
      expect(attempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["alias", "canonical"],
    ["canonical", "alias"]
  ] as const)("joins alias and canonical run references with %s first", async (firstKind, secondKind) => {
    const controlled = controlledDocumentHydration(false, "run_events");
    const alias = "run-local-alias";
    const canonical = "run-canonical-id";
    (controlled.store as unknown as { idAliases: Map<string, string> }).idAliases.set(alias, canonical);
    const runIdFor = (kind: "alias" | "canonical") => kind === "alias" ? alias : canonical;

    const first = controlled.store.prepareRefresh(
      { runId: runIdFor(firstKind), sinceSequence: 7 },
      { sections: ["executionEvents"] }
    );
    await vi.waitFor(() => expect(controlled.documentReads()).toBe(1));
    const second = controlled.store.prepareRefresh(
      { runId: runIdFor(secondKind), sinceSequence: 7 },
      { sections: ["executionEvents"] }
    );

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const readsBeforeRelease = controlled.documentReads();
    controlled.releaseDocuments();
    const handles = await Promise.all([first, second]);

    expect(readsBeforeRelease).toBe(1);
    expect(handles[0]!.prepared).toBe(handles[1]!.prepared);
  });

  it.each([
    ["strict", "permissive"],
    ["permissive", "strict"]
  ] as const)("isolates strict rejection when %s policy starts first", async (first, second) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const results = await runConcurrentDocumentPolicies([first, second], {
        strict: {
          sections: ["documents"],
          degradeOnError: false,
          requiredSections: [],
          quietDegrade: true
        },
        permissive: {
          sections: ["documents"],
          degradeOnError: true,
          requiredSections: [],
          quietDegrade: true
        }
      }, true);

      const strictResult = results.strict!;
      expect(strictResult.status).toBe("rejected");
      if (strictResult.status === "rejected") {
        expect(strictResult.reason).toBeInstanceOf(StoreHydrationError);
        expect(strictResult.reason).toMatchObject({ facet: "documents" });
      }
      expect(results.permissive!.status).toBe("fulfilled");
    } finally {
      warning.mockRestore();
    }
  });

  it.each([
    ["required", "optional"],
    ["optional", "required"]
  ] as const)("keeps required-section strictness when %s policy starts first", async (first, second) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const results = await runConcurrentDocumentPolicies([first, second], {
        required: {
          sections: ["documents"],
          degradeOnError: true,
          requiredSections: ["documents"],
          quietDegrade: true
        },
        optional: {
          sections: ["documents"],
          degradeOnError: true,
          requiredSections: [],
          quietDegrade: true
        }
      }, true);

      const requiredResult = results.required!;
      expect(requiredResult.status).toBe("rejected");
      if (requiredResult.status === "rejected") {
        expect(requiredResult.reason).toBeInstanceOf(StoreHydrationError);
        expect(requiredResult.reason).toMatchObject({ facet: "documents" });
      }
      expect(results.optional!.status).toBe("fulfilled");
    } finally {
      warning.mockRestore();
    }
  });

  it.each([
    ["hydration budget", "left", { hydrationBudgetMs: 5_000 }, { hydrationBudgetMs: 10_000 }],
    ["hydration budget", "right", { hydrationBudgetMs: 5_000 }, { hydrationBudgetMs: 10_000 }],
    ["quiet degradation", "left", { quietDegrade: false }, { quietDegrade: true }],
    ["quiet degradation", "right", { quietDegrade: false }, { quietDegrade: true }],
    [
      "transient retry policy",
      "left",
      { transientRetry: { retries: 1, baseMs: 10, jitterMs: 0 } },
      { transientRetry: { retries: 2, baseMs: 10, jitterMs: 0 } }
    ],
    [
      "transient retry policy",
      "right",
      { transientRetry: { retries: 1, baseMs: 10, jitterMs: 0 } },
      { transientRetry: { retries: 2, baseMs: 10, jitterMs: 0 } }
    ]
  ] as const)("partitions concurrent %s flights with %s policy first", async (
    _label,
    first,
    leftPolicy,
    rightPolicy
  ) => {
    const basePolicy: SupabaseRefreshOptions = {
      sections: ["documents"],
      degradeOnError: true,
      requiredSections: []
    };
    const second = first === "left" ? "right" : "left";
    const results = await runConcurrentDocumentPolicies([first, second], {
      left: { ...basePolicy, ...leftPolicy },
      right: { ...basePolicy, ...rightPolicy }
    }, false);

    const leftResult = results.left!;
    const rightResult = results.right!;
    expect(leftResult.status).toBe("fulfilled");
    expect(rightResult.status).toBe("fulfilled");
    if (leftResult.status === "fulfilled" && rightResult.status === "fulfilled") {
      expect(leftResult.value.prepared).not.toBe(rightResult.value.prepared);
    }
  });

  it.each([
    [60_000, 120_000],
    [120_000, 60_000]
  ] as const)("partitions an open flight across freshness policy change %i -> %i", async (
    firstTtlMs,
    secondTtlMs
  ) => {
    const controlled = controlledDocumentHydration(false);
    controlled.store.setFreshnessPolicy({ ttlMs: firstTtlMs, alwaysFresh: [] });
    const first = controlled.store.prepareRefresh({}, { sections: ["documents"] });
    await vi.waitFor(() => expect(controlled.documentReads()).toBe(1));

    controlled.store.setFreshnessPolicy({ ttlMs: secondTtlMs, alwaysFresh: [] });
    const second = controlled.store.prepareRefresh({}, { sections: ["documents"] });
    let partitionFailure: unknown;
    try {
      await vi.waitFor(() => expect(controlled.documentReads()).toBe(2));
    } catch (error) {
      partitionFailure = error;
    } finally {
      controlled.releaseDocuments();
    }
    const handles = await Promise.all([first, second]);
    if (partitionFailure) throw partitionFailure;

    expect(handles[0]!.prepared).not.toBe(handles[1]!.prepared);
  });

  it.each([
    ["section with tracker", true, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ sections: ["documents"] })],
    ["section without tracker", false, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ sections: ["documents"] })],
    ["table with tracker", true, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ tables: ["documents"] })],
    ["table without tracker", false, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ tables: ["documents"] })]
  ] as const)("starts a fresh same-facet flight after %s invalidation", async (
    _label,
    withTracker,
    invalidate
  ) => {
    const controlled = controlledDocumentHydration(false);
    if (withTracker) controlled.store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    const first = controlled.store.prepareRefresh({}, { sections: ["documents"] });
    await vi.waitFor(() => expect(controlled.documentReads()).toBe(1));

    invalidate(controlled.store);
    const second = controlled.store.prepareRefresh({}, { sections: ["documents"] });
    let partitionFailure: unknown;
    try {
      await vi.waitFor(() => expect(controlled.documentReads()).toBe(2));
    } catch (error) {
      partitionFailure = error;
    } finally {
      controlled.releaseDocuments();
    }
    const handles = await Promise.all([first, second]);
    if (partitionFailure) throw partitionFailure;

    expect(handles[0]!.prepared).not.toBe(handles[1]!.prepared);
    expect(() => controlled.store.commitRefresh(handles[0]!)).toThrow(
      /^Supabase refresh handle became stale before commit/
    );
    expect(() => controlled.store.commitRefresh(handles[1]!)).not.toThrow();
  });

  it.each([
    ["configured", true],
    ["absent", false]
  ] as const)("binds invalidation generations before a cold scope lookup when the tracker is %s", async (
    _label,
    withTracker
  ) => {
    const controlled = controlledDocumentHydration(false, "workspaces", true);
    if (withTracker) controlled.store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    const pending = controlled.store.prepareRefresh({}, { sections: ["documents"] });
    await vi.waitFor(() => expect(controlled.documentReads()).toBe(1));

    controlled.store.invalidateFreshness({ sections: ["documents"] });
    controlled.releaseDocuments();
    const handle = await pending;

    expect(() => controlled.store.commitRefresh(handle)).toThrow(
      /^Supabase refresh handle became stale before commit/
    );
  });

  it.each([
    ["documents before memory section with tracker", "documents", "documents", true,
      (store: SupabaseHubStore) => store.invalidateFreshness({ sections: ["memory"] })],
    ["documents before memory section without tracker", "documents", "documents", false,
      (store: SupabaseHubStore) => store.invalidateFreshness({ sections: ["memory"] })],
    ["documents before memory table with tracker", "documents", "documents", true,
      (store: SupabaseHubStore) => store.invalidateFreshness({ tables: ["memories"] })],
    ["documents before memory table without tracker", "documents", "documents", false,
      (store: SupabaseHubStore) => store.invalidateFreshness({ tables: ["memories"] })],
    ["memory before documents section with tracker", "memory", "memories", true,
      (store: SupabaseHubStore) => store.invalidateFreshness({ sections: ["documents"] })],
    ["memory before documents section without tracker", "memory", "memories", false,
      (store: SupabaseHubStore) => store.invalidateFreshness({ sections: ["documents"] })],
    ["memory before documents table with tracker", "memory", "memories", true,
      (store: SupabaseHubStore) => store.invalidateFreshness({ tables: ["documents"] })],
    ["memory before documents table without tracker", "memory", "memories", false,
      (store: SupabaseHubStore) => store.invalidateFreshness({ tables: ["documents"] })]
  ] as const)("keeps an unrelated open flight joinable for %s", async (
    _label,
    requestedSection,
    waitForTable,
    withTracker,
    invalidate
  ) => {
    const controlled = controlledDocumentHydration(false, waitForTable);
    if (withTracker) controlled.store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    const first = controlled.store.prepareRefresh({}, { sections: [requestedSection] });
    await vi.waitFor(() => expect(controlled.documentReads()).toBe(1));

    invalidate(controlled.store);
    const second = controlled.store.prepareRefresh({}, { sections: [requestedSection] });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const readsBeforeRelease = controlled.documentReads();
    controlled.releaseDocuments();
    const handles = await Promise.all([first, second]);

    expect(readsBeforeRelease).toBe(1);
    expect(handles[0]!.prepared).toBe(handles[1]!.prepared);
    expect(() => controlled.store.commitRefresh(handles[0]!)).not.toThrow();
    expect(() => controlled.store.commitRefresh(handles[1]!)).not.toThrow();
  });

  it.each([
    ["section with tracker", true, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ sections: ["documents"] })],
    ["section without tracker", false, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ sections: ["documents"] })],
    ["table with tracker", true, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ tables: ["documents"] })],
    ["table without tracker", false, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ tables: ["documents"] })],
    ["all facets with tracker", true, (store: SupabaseHubStore) => store.invalidateFreshness("all")],
    ["all facets without tracker", false, (store: SupabaseHubStore) => store.invalidateFreshness("all")]
  ] as const)("rejects a prepared handle after %s invalidation without applying or stamping it", async (
    _label,
    withTracker,
    invalidate
  ) => {
    const controlled = controlledDocumentHydration(false);
    if (withTracker) controlled.store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    const pending = controlled.store.prepareRefresh({}, { sections: ["documents"] });
    await vi.waitFor(() => expect(controlled.documentReads()).toBe(1));
    controlled.releaseDocuments();
    const handle = await pending;
    const before = structuredClone(controlled.store.snapshot());

    invalidate(controlled.store);
    const hydratedBeforeCommit = snapshotProcessFacetFreshnessTelemetry().facets.documents.hydrated;

    expect(() => controlled.store.commitRefresh(handle)).toThrow(
      /^Supabase refresh handle became stale before commit/
    );
    expect(controlled.store.snapshot()).toEqual(before);
    expect(snapshotProcessFacetFreshnessTelemetry().facets.documents.hydrated)
      .toBe(hydratedBeforeCommit);
    await controlled.store.prepareRefresh({}, { sections: ["documents"] });
    expect(controlled.documentReads()).toBe(2);
  });

  it.each([
    ["empty lists with tracker", true, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ tables: [], sections: [] })],
    ["empty lists without tracker", false, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ tables: [], sections: [] })],
    ["non-hydrated table with tracker", true, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ tables: ["bench_traces"] })],
    ["non-hydrated table without tracker", false, (store: SupabaseHubStore) =>
      store.invalidateFreshness({ tables: ["bench_traces"] })]
  ] as const)("does not stale a prepared handle for a true no-op %s invalidation", async (
    _label,
    withTracker,
    invalidate
  ) => {
    const controlled = controlledDocumentHydration(false);
    if (withTracker) controlled.store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    const pending = controlled.store.prepareRefresh({}, { sections: ["documents"] });
    await vi.waitFor(() => expect(controlled.documentReads()).toBe(1));
    controlled.releaseDocuments();
    const handle = await pending;

    invalidate(controlled.store);

    expect(() => controlled.store.commitRefresh(handle)).not.toThrow();
  });

  it.each([1, 3, 5])("starts one shared operation for each of %i distinct keys", async (count) => {
    const registry = new HydrationFlightRegistry();
    const start = vi.fn(async () => "ok");

    await Promise.all(Array.from({ length: count }, (_, index) =>
      registry.run(`scope-${index}|documents`, {}, start)
    ));

    expect(start).toHaveBeenCalledTimes(count);
    expect(registry.inFlight()).toBe(0);
  });

  it("detaches one aborted joiner without aborting the shared flight", async () => {
    const registry = new HydrationFlightRegistry();
    const shared = deferred<string>();
    let sharedSignal!: AbortSignal;
    const start = (signal: AbortSignal) => {
      sharedSignal = signal;
      return shared.promise;
    };
    const firstController = new AbortController();
    const first = registry.run("scope|memory", { signal: firstController.signal }, start);
    const second = registry.run("scope|memory", {}, start);

    firstController.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError", code: "hydration_aborted" });
    expect(sharedSignal.aborted).toBe(false);

    shared.resolve("shared-result");
    await expect(second).resolves.toBe("shared-result");
  });

  it("aborts the shared signal when the last attached caller detaches", async () => {
    const registry = new HydrationFlightRegistry();
    let sharedSignal!: AbortSignal;
    const controller = new AbortController();
    const caller = registry.run("scope|skills", { signal: controller.signal }, (signal) => {
      sharedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("shared aborted")), { once: true });
      });
    });

    controller.abort();
    await expect(caller).rejects.toMatchObject({ name: "AbortError", code: "hydration_aborted" });
    expect(sharedSignal.aborted).toBe(true);
    await vi.waitFor(() => expect(registry.inFlight()).toBe(0));
  });

  it("starts a fresh flight for a same-tick caller after the sole caller aborts", async () => {
    const registry = new HydrationFlightRegistry();
    const operations: Array<ReturnType<typeof deferred<string>>> = [];
    const start = vi.fn((_signal: AbortSignal) => {
      const operation = deferred<string>();
      operations.push(operation);
      return operation.promise;
    });
    const controller = new AbortController();
    const first = registry.run("scope|receipts", { signal: controller.signal }, start);

    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError", code: "hydration_aborted" });
    const newcomer = registry.run("scope|receipts", {}, start);

    try {
      expect(start).toHaveBeenCalledTimes(2);
      operations[1]!.resolve("fresh-result");
      await expect(newcomer).resolves.toBe("fresh-result");
    } finally {
      for (const operation of operations) operation.resolve("cleanup");
      await Promise.allSettled([newcomer]);
    }
  });

  it("rejects every attached caller with the same shared error instance", async () => {
    const registry = new HydrationFlightRegistry();
    const shared = deferred<string>();
    const first = registry.run("scope|receipts", {}, () => shared.promise);
    const second = registry.run("scope|receipts", {}, () => shared.promise);
    const failure = new Error("shared hydration failed");

    shared.reject(failure);
    const results = await Promise.allSettled([first, second]);

    expect(results[0]).toMatchObject({ status: "rejected", reason: failure });
    expect(results[1]).toMatchObject({ status: "rejected", reason: failure });
    expect((results[0] as PromiseRejectedResult).reason).toBe(failure);
    expect((results[1] as PromiseRejectedResult).reason).toBe(failure);
  });

  it("starts a fresh flight after the previous operation settles", async () => {
    const registry = new HydrationFlightRegistry();
    const start = vi.fn(async () => start.mock.calls.length);

    await expect(registry.run("scope|documents", {}, start)).resolves.toBe(1);
    await expect(registry.run("scope|documents", {}, start)).resolves.toBe(2);

    expect(start).toHaveBeenCalledTimes(2);
    expect(registry.inFlight()).toBe(0);
  });
});
