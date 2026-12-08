import { afterEach, describe, expect, it, vi } from "vitest";

import type { PointOpResult } from "../src/point-operations.js";
import {
  createSupabaseTransportAdmission,
  DEFAULT_TRANSIENT_RETRY_ATTEMPTS,
  isStoreTemporarilyUnavailableError,
  isTransientStoreError,
  retryReadUnavailable,
  retryTransient,
  retryTransientPoint,
  retryWriteLoadUnavailable,
  STORE_TEMPORARILY_UNAVAILABLE_CODE,
  StoreTemporarilyUnavailableError,
  transientRetryDelayMs
} from "../src/store/transient-retry.js";

afterEach(() => {
  vi.useRealTimers();
});

const instant = { baseMs: 0 };

describe("retry and admission numeric boundaries", () => {
  it.each([NaN, Infinity, -Infinity, 0, -1])("normalizes invalid delay attempt %s to the first attempt", (attempt) => {
    expect(transientRetryDelayMs(50, attempt, () => 0.5)).toBe(75);
  });

  it("floors fractional attempts and bounds delays to the timer's supported range", () => {
    expect(transientRetryDelayMs(50, 2.9, () => 0.5)).toBe(125);
    expect(transientRetryDelayMs(50, Number.MAX_VALUE, () => 0.5)).toBe(2 ** 31 - 1);
    expect(transientRetryDelayMs(Number.MAX_VALUE, 2, () => 0.5)).toBe(2 ** 31 - 1);
    expect(transientRetryDelayMs(0, Number.MAX_VALUE, () => 0.5)).toBe(0);
  });

  it.each([NaN, Infinity, -Infinity, -1])("bounds invalid queued admission wait %s to the default deadline", async (maxWaitMs) => {
    vi.useFakeTimers();
    const admission = createSupabaseTransportAdmission({ limit: 1, maxWaitMs });
    const release = await admission.acquire();
    const controller = new AbortController();
    let outcome: unknown;
    const pending = admission.acquire(controller.signal).then(
      (queuedRelease) => { outcome = "admitted"; queuedRelease("cancelled"); },
      (error: unknown) => { outcome = error; }
    );
    try {
      await vi.advanceTimersByTimeAsync(14_999);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(outcome).toMatchObject({ name: "SupabaseAdmissionTimeoutError" });
    } finally {
      controller.abort();
      release("cancelled");
      await pending;
    }
  });

  it.each([2 ** 31, Number.MAX_VALUE])("clamps overflowing queued admission wait %s to Node's timer maximum", async (maxWaitMs) => {
    vi.useFakeTimers();
    const admission = createSupabaseTransportAdmission({ limit: 1, maxWaitMs });
    const release = await admission.acquire();
    const controller = new AbortController();
    let outcome: unknown;
    const pending = admission.acquire(controller.signal).then(
      (queuedRelease) => { outcome = "admitted"; queuedRelease("cancelled"); },
      (error: unknown) => { outcome = error; }
    );
    try {
      await vi.advanceTimersByTimeAsync(2 ** 31 - 2);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(outcome).toMatchObject({ name: "SupabaseAdmissionTimeoutError" });
    } finally {
      controller.abort();
      release("cancelled");
      await pending;
    }
  });

  it.each([0, 25])("preserves the ordinary queued admission deadline %s", async (maxWaitMs) => {
    vi.useFakeTimers();
    const admission = createSupabaseTransportAdmission({ limit: 1, maxWaitMs });
    const release = await admission.acquire();
    let outcome: unknown;
    const pending = admission.acquire().then(
      (queuedRelease) => { outcome = "admitted"; queuedRelease("cancelled"); },
      (error: unknown) => { outcome = error; }
    );
    try {
      if (maxWaitMs > 0) {
        await vi.advanceTimersByTimeAsync(maxWaitMs - 1);
        expect(outcome).toBeUndefined();
      }
      await vi.advanceTimersByTimeAsync(maxWaitMs === 0 ? 0 : 1);
      await pending;
      expect(outcome).toMatchObject({ name: "SupabaseAdmissionTimeoutError" });
    } finally {
      release("cancelled");
      await pending;
    }
  });

  it("normalizes an invalid per-acquisition override without losing queue progress", async () => {
    vi.useFakeTimers();
    const admission = createSupabaseTransportAdmission({ limit: 1, maxWaitMs: 25 });
    const release = await admission.acquire();
    let admitted = false;
    let failure: unknown;
    const pending = admission.acquire(undefined, "interactive", NaN).then(
      (queuedRelease) => { admitted = true; queuedRelease("success"); },
      (error: unknown) => { failure = error; }
    );
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(admitted).toBe(false);
      expect(failure).toBeUndefined();
    } finally {
      release("success");
      await pending;
    }
    expect(admitted).toBe(true);
    expect(failure).toBeUndefined();
  });

  it.each([[NaN, 2], [Infinity, 2], [-Infinity, 2], [0, 1], [-3, 1]])(
    "normalizes admission limit %s to exactly %s slots", async (limit, slots) => {
    vi.useFakeTimers();
    const admission = createSupabaseTransportAdmission({ limit, maxWaitMs: 100 });
    const controller = new AbortController();
    const releases: Array<Awaited<ReturnType<typeof admission.acquire>> | undefined> = [];
    const pending = Array.from({ length: slots + 1 }, async (_, index) => {
      try {
        releases[index] = await admission.acquire(controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      }
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(releases.map(Boolean)).toEqual(Array(slots).fill(true));
      releases[0]!("success");
      await vi.advanceTimersByTimeAsync(0);
      expect(releases.map(Boolean)).toEqual(Array(slots + 1).fill(true));
    } finally {
      controller.abort();
      for (const release of releases) release?.("cancelled");
      await Promise.all(pending);
    }
  });
});

describe("isTransientStoreError", () => {

  it.each([
    ["POSIX", "missing corpus directory /tmp/refresh-timeout-wt/x"],
    ["home", "missing corpus directory ~/refresh-timeout-wt/x"],
    ["Windows", "missing corpus directory C:\\refresh-timeout-wt\\x"],
    ["quoted", "missing corpus directory '/tmp/timeout-wt/x'"],
    ["double quoted", 'missing corpus directory "/tmp/timeout-wt/x"'],
    ["quoted with spaces", "missing corpus directory '/tmp/a timeout 503/x'"],
    ["double quoted with spaces", 'missing corpus directory "C:\\a timeout 503\\x"'],
    ["parenthesized with spaces", "missing corpus directory (/tmp/a timeout 503/x)"],
    ["parenthesized", "missing corpus directory (/tmp/timeout-wt/x)"],
    ["assignment", "missing corpus directory path=/tmp/timeout-wt/x"],
    ["leading path", "/tmp/timeout-wt/x is missing"],
    ["concurrency marker", "missing corpus directory /tmp/deadlock/x"],
    ["concurrency index", "missing corpus directory /tmp/run_events_sequence_unique/x"]
  ])("ignores transient-looking text in a %s path", (_name, message) => {
    const error = new Error(message);
    expect(isTransientStoreError(error)).toBe(false);
    expect(error.message).toBe(message);
  });

  it.each([
    "fetch failed: timeout",
    "statement timeout",
    "missing corpus directory /tmp/timeout-wt/x; statement timeout"
  ])("retains actual transient prose outside paths: %s", (message) => {
    expect(isTransientStoreError(new Error(message))).toBe(true);
  });

  it("retains transient prose after a quoted path containing spaces", () => {
    expect(isTransientStoreError(new Error("missing '/tmp/a timeout 503/x'; statement timeout"))).toBe(true);
  });

  it.each([
    ["hydration envelope", "store hydrate failed for facet executionControl: store_hydration_failed"],
    ["bare TimeoutError", new Error("TimeoutError: The operation was aborted due to timeout")],
    ["statement timeout", "canceling statement due to statement timeout"],
    ["abort", "The operation was aborted"],
    ["fetch failure", "fetch failed"],
    ["connection reset", "ECONNRESET"],
    ["pool pressure", "too many connections"],
    ["service unavailable", "503 Service Unavailable"],
    ["resolve failure", "workspace resolve failed: TimeoutError"],
    ["keyed select failure", "workflow_tasks select failed: TimeoutError"],
    ["rpc failure", "resolve_agent_enrollment rpc failed: fetch failed"],
    ["honest unavailable error", new StoreTemporarilyUnavailableError("facet executionControl")],
    ["object with message", { message: "socket hang up" }]
  ])("classifies %s as transient", (_name, error) => {
    expect(isTransientStoreError(error)).toBe(true);
  });

  it.each([
    ["genuine not-found", new Error("Workflow task t1 not found in scope.")],
    ["permission", "permission denied for table workflow_tasks"],
    ["separation of duties", "A distinct seat must answer"],
    ["contract violation", new TypeError("workflow task row mapper contract violated")],
    ["empty", ""],
    ["null", null],
    ["undefined", undefined]
  ])("classifies %s as NOT transient", (_name, error) => {
    expect(isTransientStoreError(error)).toBe(false);
  });
});

describe("StoreTemporarilyUnavailableError", () => {
  it("names the hydration timeout and never claims not-found", () => {
    const error = new StoreTemporarilyUnavailableError("workflow task t1 (facet executionControl)");
    expect(error.message).toMatch(/^store temporarily unavailable \(hydration timeout\)/);
    expect(error.message).not.toMatch(/not found/i);
    expect(error.retryable).toBe(true);
    expect(error.code).toBe(STORE_TEMPORARILY_UNAVAILABLE_CODE);
  });

  it("carries its cause and stays detectable across serialization-ish shapes", () => {
    const cause = new Error("TimeoutError: run_events select failed");
    const error = new StoreTemporarilyUnavailableError("detail", { cause });
    expect(error.cause).toBe(cause);
    expect(isStoreTemporarilyUnavailableError(error)).toBe(true);
    expect(isStoreTemporarilyUnavailableError({ code: STORE_TEMPORARILY_UNAVAILABLE_CODE })).toBe(true);
    expect(isStoreTemporarilyUnavailableError(new Error("plain"))).toBe(false);
    expect(isStoreTemporarilyUnavailableError(undefined)).toBe(false);
  });

  it("is itself in the transient class so outer retry layers recognize it", () => {
    expect(isTransientStoreError(new StoreTemporarilyUnavailableError())).toBe(true);
  });
});

describe("transientRetryDelayMs", () => {
  it("grows exponentially with a bounded full-jitter increment", () => {
    expect(transientRetryDelayMs(200, 1, () => 0)).toBe(200);
    expect(transientRetryDelayMs(200, 2, () => 0)).toBe(400);
    expect(transientRetryDelayMs(200, 3, () => 0)).toBe(800);
    expect(transientRetryDelayMs(200, 1, () => 0.5)).toBe(300);
    // Jitter stays strictly under one full base increment.
    expect(transientRetryDelayMs(200, 1, () => 1)).toBeLessThan(400);
    expect(transientRetryDelayMs(200, 1, () => 1)).toBeGreaterThanOrEqual(200);
  });
});

describe("retryTransient", () => {
  it("retries through the transient class and returns the eventual success", async () => {
    let attempts = 0;
    const result = await retryTransient(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("TimeoutError: workflow_tasks select timed out");
      return "ok";
    }, instant);
    expect(result).toBe("ok");
    expect(attempts).toBe(DEFAULT_TRANSIENT_RETRY_ATTEMPTS);
  });

  it("propagates a non-transient error on the FIRST attempt, unchanged", async () => {
    let attempts = 0;
    const genuine = new Error("Workflow task t1 not found in scope.");
    await expect(retryTransient(async () => {
      attempts += 1;
      throw genuine;
    }, instant)).rejects.toBe(genuine);
    expect(attempts).toBe(1);
  });

  it("exhausts bounded attempts and rethrows the last transient error", async () => {
    let attempts = 0;
    await expect(retryTransient(async () => {
      attempts += 1;
      throw new Error(`fetch failed (attempt ${attempts})`);
    }, { ...instant, attempts: 3 })).rejects.toThrow(/fetch failed \(attempt 3\)/);
    expect(attempts).toBe(3);
  });

  it("clamps attempts below 1 to a single try", async () => {
    let attempts = 0;
    await expect(retryTransient(async () => {
      attempts += 1;
      throw new Error("fetch failed");
    }, { ...instant, attempts: 0 })).rejects.toThrow(/fetch failed/);
    expect(attempts).toBe(1);
  });

  it("awaits beforeRetry between attempts (the re-hydrate seam)", async () => {
    const order: string[] = [];
    let attempts = 0;
    await retryTransient(async () => {
      attempts += 1;
      order.push(`run${attempts}`);
      if (attempts < 2) throw new Error("fetch failed");
      return "ok";
    }, {
      ...instant,
      beforeRetry: async ({ attempt, attempts: total }) => {
        order.push(`rehydrate:${attempt}/${total}`);
      }
    });
    expect(order).toEqual(["run1", "rehydrate:1/3", "run2"]);
  });

  it("backs off exponentially on deterministic fake time", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const pending = retryTransient(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("fetch failed");
      return "ok";
    }, { baseMs: 100, random: () => 0 });

    await vi.advanceTimersByTimeAsync(99);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(199);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe("ok");
  });
});

describe("retryTransientPoint", () => {
  const unavailable = (committed?: boolean): PointOpResult<string> => ({
    state: "unavailable",
    ...(committed === undefined ? {} : { committed }),
    retryable: true,
    failure: "Task data timed out. TimeoutError"
  });

  it("returns found immediately without retrying", async () => {
    let attempts = 0;
    const result = await retryTransientPoint(async () => {
      attempts += 1;
      return { state: "found", value: "task" } as PointOpResult<string>;
    }, instant);
    expect(result).toMatchObject({ state: "found", value: "task" });
    expect(attempts).toBe(1);
  });

  it("NEVER retries an authoritative absent result", async () => {
    let attempts = 0;
    const result = await retryTransientPoint(async () => {
      attempts += 1;
      return { state: "absent" } as PointOpResult<string>;
    }, instant);
    expect(result).toEqual({ state: "absent" });
    expect(attempts).toBe(1);
  });

  it("retries a retryable unavailable result until it recovers", async () => {
    let attempts = 0;
    const result = await retryTransientPoint<string>(async () => {
      attempts += 1;
      if (attempts < 3) return unavailable(false);
      return { state: "found", value: "recovered" };
    }, instant);
    expect(result).toMatchObject({ state: "found", value: "recovered" });
    expect(attempts).toBe(3);
  });

  it("retries a THROWN transient (paths that raise instead of returning unavailable)", async () => {
    let attempts = 0;
    const result = await retryTransientPoint<string>(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("TimeoutError: keyed select timed out");
      return { state: "found", value: "recovered" };
    }, instant);
    expect(result).toMatchObject({ state: "found", value: "recovered" });
    expect(attempts).toBe(2);
  });

  it("propagates a thrown non-transient immediately", async () => {
    let attempts = 0;
    await expect(retryTransientPoint<string>(async () => {
      attempts += 1;
      throw new TypeError("row mapper contract violated");
    }, instant)).rejects.toThrow(/row mapper contract violated/);
    expect(attempts).toBe(1);
  });

  it("returns the last unavailable result after exhaustion (still honest + retryable)", async () => {
    let attempts = 0;
    const result = await retryTransientPoint<string>(async () => {
      attempts += 1;
      return unavailable(false);
    }, { ...instant, attempts: 3 });
    expect(attempts).toBe(3);
    expect(result).toMatchObject({ state: "unavailable", retryable: true });
    expect(result.failure).not.toMatch(/not found/i);
  });

  it("respects retryable:false on an unavailable result", async () => {
    let attempts = 0;
    const result = await retryTransientPoint<string>(async () => {
      attempts += 1;
      return { state: "unavailable", retryable: false, failure: "hard down" };
    }, instant);
    expect(attempts).toBe(1);
    expect(result).toMatchObject({ state: "unavailable", retryable: false });
  });

  describe("write predicate (retryWriteLoadUnavailable)", () => {
    it("replays only the load-phase unavailable (committed === false)", () => {
      expect(retryWriteLoadUnavailable(unavailable(false))).toBe(true);
    });

    it("never replays a write-ambiguous result (committed unknown)", () => {
      expect(retryWriteLoadUnavailable(unavailable(undefined))).toBe(false);
    });

    it("never replays absent or found", () => {
      expect(retryWriteLoadUnavailable({ state: "absent" })).toBe(false);
      expect(retryWriteLoadUnavailable({ state: "found" })).toBe(false);
    });

    it("stops the point retry loop at a write-ambiguous result", async () => {
      let attempts = 0;
      const result = await retryTransientPoint<string>(async () => {
        attempts += 1;
        return unavailable(undefined);
      }, { ...instant, shouldRetry: retryWriteLoadUnavailable });
      expect(attempts).toBe(1);
      expect(result).toMatchObject({ state: "unavailable" });
    });
  });

  describe("read predicate (retryReadUnavailable)", () => {
    it("replays any retryable unavailable including write-shaped ones", () => {
      expect(retryReadUnavailable(unavailable(false))).toBe(true);
      expect(retryReadUnavailable(unavailable(undefined))).toBe(true);
      expect(retryReadUnavailable({ state: "absent" })).toBe(false);
    });
  });

  describe("boundary & non-finite baseMs safety", () => {
    it("normalizes non-finite or NaN baseMs to default delay in transientRetryDelayMs", () => {
      const delay = transientRetryDelayMs(NaN, 1, () => 0.5);
      expect(Number.isFinite(delay)).toBe(true);
      expect(delay).toBeGreaterThan(0);
    });

    it("falls back to default baseMs when baseMs is NaN in retryTransient instead of skipping backoff", async () => {
      let sleepCalled = false;
      let attempts = 0;
      await expect(retryTransient(async () => {
        attempts += 1;
        if (attempts < 2) throw new Error("fetch failed");
        return "ok";
      }, {
        baseMs: NaN,
        attempts: 2,
        sleep: async () => { sleepCalled = true; }
      })).resolves.toBe("ok");

      expect(sleepCalled).toBe(true);
    });
  });
});
