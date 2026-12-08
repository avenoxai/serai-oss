import { describe, expect, it } from "vitest";
import { createConcurrencyGate, retryTransientRead, supabaseHydrateConcurrency } from "../src/supabase-store.js";
import {
  hasSupabaseRuntimeEnv,
  isUniqueViolationError,
  normalizeWorkspaceReference,
  projectLookupCandidates,
  supabaseTimeoutMs
} from "../src/supabase/runtime-config.js";

// Step 1 (dogfood A1 follow-up): store.refresh() previously fanned out ~70 facet selects in one
// unbounded Promise.all, saturating the HTTP connection pool so the losers breached the per-request
// timeout and cascaded (`refreshAbort.abort()`), hard-failing required-refresh callers like
// invoke-tool / hook-stop. The bounded gate + one transient retry are the structural fix. These pin
// the two extracted primitives; the live `hub invoke-tool` re-run is the end-to-end proof.

describe("supabaseHydrateConcurrency", () => {
  it("defaults to 2 when unset or blank", () => {
    expect(supabaseHydrateConcurrency({})).toBe(2);
    expect(supabaseHydrateConcurrency({ SERAI_SUPABASE_HYDRATE_CONCURRENCY: "   " })).toBe(2);
  });

  it("honors a positive override and floors fractional values", () => {
    expect(supabaseHydrateConcurrency({ SERAI_SUPABASE_HYDRATE_CONCURRENCY: "3" })).toBe(3);
    expect(supabaseHydrateConcurrency({ SERAI_SUPABASE_HYDRATE_CONCURRENCY: "8.9" })).toBe(8);
  });

  it("falls back to the default on non-numeric or non-positive input", () => {
    expect(supabaseHydrateConcurrency({ SERAI_SUPABASE_HYDRATE_CONCURRENCY: "nope" })).toBe(2);
    expect(supabaseHydrateConcurrency({ SERAI_SUPABASE_HYDRATE_CONCURRENCY: "0" })).toBe(2);
    expect(supabaseHydrateConcurrency({ SERAI_SUPABASE_HYDRATE_CONCURRENCY: "-4" })).toBe(2);
  });
});

describe("supabase runtime config helpers", () => {
  it("parses the fetch timeout env with the same positive-number fallback contract", () => {
    expect(supabaseTimeoutMs({})).toBe(10_000);
    expect(supabaseTimeoutMs({ SERAI_SUPABASE_TIMEOUT_MS: "   " })).toBe(10_000);
    expect(supabaseTimeoutMs({ SERAI_SUPABASE_TIMEOUT_MS: "2500.9" })).toBe(2500);
    expect(supabaseTimeoutMs({ SERAI_SUPABASE_TIMEOUT_MS: "0" })).toBe(10_000);
    expect(supabaseTimeoutMs({ SERAI_SUPABASE_TIMEOUT_MS: "nope" })).toBe(10_000);
  });

  it("detects runtime Supabase credentials unless demo override flags force local mode", () => {
    expect(hasSupabaseRuntimeEnv({
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role"
    })).toBe(true);
    expect(hasSupabaseRuntimeEnv({
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role"
    })).toBe(true);
    expect(hasSupabaseRuntimeEnv({
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role",
      SERAI_RUNTIME_MODE: "demo"
    })).toBe(false);
    expect(hasSupabaseRuntimeEnv({
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role",
      VEGRUN_FORCE_DEMO: "1"
    })).toBe(false);
    expect(hasSupabaseRuntimeEnv({ SUPABASE_URL: "https://example.supabase.co" })).toBe(false);
  });

  it("normalizes legacy demo workspace and project references without rewriting UUIDs", () => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    expect(normalizeWorkspaceReference(undefined)).toBeUndefined();
    expect(normalizeWorkspaceReference(uuid)).toBe(uuid);
    expect(normalizeWorkspaceReference("ws_demo")).toBe("northwind");
    expect(normalizeWorkspaceReference("workspace_custom")).toBe("workspace_custom");

    expect(projectLookupCandidates(undefined)).toEqual(["serai", "default"]);
    expect(projectLookupCandidates("proj_serai")).toEqual(["serai", "default"]);
    expect(projectLookupCandidates("proj_avenoxos")).toEqual(["avenoxos"]);
    expect(projectLookupCandidates("proj_custom_name")).toEqual(["proj_custom_name", "custom-name"]);
    expect(projectLookupCandidates(uuid)).toEqual([uuid]);
  });

  it("classifies unique-violation errors by Postgres code or message only", () => {
    expect(isUniqueViolationError({ code: "23505" })).toBe(true);
    expect(isUniqueViolationError({ message: "duplicate key value violates unique constraint \"idx\"" })).toBe(true);
    expect(isUniqueViolationError({ code: "23503", message: "foreign key violation" })).toBe(false);
    expect(isUniqueViolationError({})).toBe(false);
  });
});

describe("createConcurrencyGate", () => {
  it("never lets more than `limit` tasks run at once, yet runs them all", async () => {
    const gate = createConcurrencyGate(3);
    let inFlight = 0;
    let maxInFlight = 0;
    let completed = 0;
    const task = async () => {
      const release = await gate();
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight--;
      completed++;
      release();
    };
    await Promise.all(Array.from({ length: 10 }, () => task()));
    // The cap is the load-bearing invariant (unbounded fan-out is exactly the bug being fixed)…
    expect(maxInFlight).toBeLessThanOrEqual(3);
    // …and it really parallelized up to the cap rather than serializing.
    expect(maxInFlight).toBe(3);
    expect(completed).toBe(10);
  });

  it("hands a freed slot to a waiter and a double-release mints no phantom slot", async () => {
    const gate = createConcurrencyGate(2);
    const releaseA = await gate();
    await gate(); // second slot held for the duration; both slots now taken

    let thirdAcquired = false;
    void gate().then(() => {
      thirdAcquired = true;
    });
    await Promise.resolve();
    expect(thirdAcquired).toBe(false); // parked — no slot available

    releaseA(); // hands the slot straight to the waiting third acquire
    releaseA(); // double release MUST be a no-op
    await Promise.resolve();
    await Promise.resolve();
    expect(thirdAcquired).toBe(true);

    // If the double-release had incremented `available`, a fourth acquire would wrongly proceed.
    let fourthAcquired = false;
    void gate().then(() => {
      fourthAcquired = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(fourthAcquired).toBe(false);
  });

  it("treats a non-positive limit as 1 (serializes) instead of deadlocking", async () => {
    const gate = createConcurrencyGate(0);
    let inFlight = 0;
    let maxInFlight = 0;
    const task = async () => {
      const release = await gate();
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight--;
      release();
    };
    await Promise.all(Array.from({ length: 4 }, () => task()));
    expect(maxInFlight).toBe(1);
  });
});

describe("retryTransientRead", () => {
  const timeout = () => new Error("TimeoutError: The operation was aborted due to timeout");

  it("absorbs a lone transient blip: retries once, then returns the success value", async () => {
    let calls = 0;
    const result = await retryTransientRead(
      async () => {
        calls++;
        if (calls === 1) throw timeout();
        return ["ok"];
      },
      { retries: 1, baseMs: 1 }
    );
    expect(result).toEqual(["ok"]);
    expect(calls).toBe(2);
  });

  it("gives up after exhausting retries and rethrows the transient error", async () => {
    let calls = 0;
    await expect(
      retryTransientRead(
        async () => {
          calls++;
          throw timeout();
        },
        { retries: 1, baseMs: 1 }
      )
    ).rejects.toThrow(/aborted due to timeout/);
    expect(calls).toBe(2); // 1 initial + 1 retry
  });

  it("never retries a non-transient error (real failures fail fast)", async () => {
    let calls = 0;
    await expect(
      retryTransientRead(
        async () => {
          calls++;
          throw new Error("duplicate key value violates unique constraint");
        },
        { retries: 3, baseMs: 1 }
      )
    ).rejects.toThrow(/unique constraint/);
    expect(calls).toBe(1);
  });

  it("skips the retry once the refresh has already aborted (keeps the cascade fast)", async () => {
    let calls = 0;
    await expect(
      retryTransientRead(
        async () => {
          calls++;
          throw timeout();
        },
        { retries: 3, baseMs: 1, isAborted: () => true }
      )
    ).rejects.toThrow(/aborted due to timeout/);
    expect(calls).toBe(1);
  });
});
