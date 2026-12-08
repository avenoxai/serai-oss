import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSupabaseRuntimeClient, retryTransientRead, supabaseHydrateConcurrency } from "../src/supabase/runtime-config.js";
import { acquireHydrateMachineSlot } from "../src/supabase/hydrate-politeness.js";
import { isSupabasePreDispatchError, createSupabaseTransportAdmission, retryTransient, retryTransientPoint, isTransientInfrastructureError, resetSupabaseTransportAdmissionForTests, supabaseTransportAdmission, SupabaseAdmissionTimeoutError, SupabaseCircuitOpenError } from "../src/store/transient-retry.js";
import { createDbRequestRecorder, DB_FIXTURE_KEY, DB_FIXTURE_URL } from "./helpers/db-request-recorder.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  resetSupabaseTransportAdmissionForTests();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
function client() { return createSupabaseRuntimeClient({ url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY }); }
async function read(db = client()) {
  return retryTransientRead(async () => {
    const { data, error } = await db.from("workspaces").select("id");
    if (error) throw error;
    return data;
  }, { retries: 1, baseMs: 0 });
}

describe("DBPERF physical transport budgets", () => {
  it("keeps an outer generic read retry from multiplying the facet owner", async () => {
    const recorder = createDbRequestRecorder(() => ({ status: 503, body: { message: "service unavailable" } }));
    vi.stubGlobal("fetch", recorder.fetch);
    await expect(retryTransient(() => read(), { attempts: 4, baseMs: 0 })).rejects.toBeDefined();
    expect(recorder.requests).toHaveLength(2);
  });

  it("caps outer point retries while preserving honest unavailability", async () => {
    const recorder = createDbRequestRecorder(() => ({ status: 503, body: { message: "service unavailable" } }));
    vi.stubGlobal("fetch", recorder.fetch);
    const result = await retryTransientPoint(async () => {
      try { await read(); return { state: "found" as const, value: true }; }
      catch { return { state: "unavailable" as const, retryable: true, failure: "service unavailable" }; }
    }, { attempts: 4, baseMs: 0 });
    expect(result.state).toBe("unavailable");
    expect(recorder.requests).toHaveLength(2);
  });

  it("does not let a generic retry replay a dispatched write", async () => {
    const recorder = createDbRequestRecorder(() => { throw new TypeError("fetch failed"); });
    vi.stubGlobal("fetch", recorder.fetch);
    const db = client();
    await expect(retryTransient(async () => {
      const { error } = await db.rpc("append_tool_call_receipt_atomic", {});
      if (error) throw error;
    }, { attempts: 4, baseMs: 0 })).rejects.toBeDefined();
    expect(recorder.requests).toHaveLength(1);
  });

  it("bounds a streaming proxy error before buffering its body", async () => {
    let produced = 0; let cancelled = false;
    vi.stubGlobal("fetch", (async () => new Response(new ReadableStream({
      pull(controller) { produced++; controller.enqueue(new Uint8Array(8192).fill(65)); },
      cancel() { cancelled = true; }
    }), { status: 502, headers: { "content-type": "text/html" } })) as typeof fetch);
    const result = await client().from("workspaces").select("id");
    expect(result.error?.message).toMatch(/Supabase HTTP 502/);
    expect(cancelled).toBe(true);
    expect(produced).toBeLessThanOrEqual(4);
    expect(result.error!.message.length).toBeLessThan(500);
  });

  it.each(["network", "timeout", "503", "520", "403"])("bounds physical attempts for %s", async (mode) => {
    const recorder = createDbRequestRecorder(() => {
      if (mode === "network") throw new TypeError("fetch failed");
      if (mode === "timeout") throw new DOMException("request timed out", "TimeoutError");
      return { status: Number(mode), body: { message: mode === "403" ? "permission denied" : "service unavailable", code: mode } };
    });
    vi.stubGlobal("fetch", recorder.fetch);
    await expect(read()).rejects.toBeDefined();
    expect(recorder.requests).toHaveLength(mode === "403" ? 1 : 2);
  });

  it("recovers a transient facet failure without replaying a successful read", async () => {
    const recorder = createDbRequestRecorder((request) => request.attempt === 1
      ? { status: 503, body: { message: "service unavailable" } } : undefined);
    vi.stubGlobal("fetch", recorder.fetch);
    expect(await read()).toHaveLength(1);
    expect(recorder.requests).toHaveLength(2);
    expect(supabaseHydrateConcurrency({})).toBe(2);
    expect(supabaseHydrateConcurrency({ SERAI_SUPABASE_HYDRATE_CONCURRENCY: "4" })).toBe(4);
  });

  it("never retries an ambiguous RPC write", async () => {
    const recorder = createDbRequestRecorder(() => { throw new TypeError("fetch failed"); });
    vi.stubGlobal("fetch", recorder.fetch);
    const result = await client().rpc("append_tool_call_receipt_atomic", { p_id: "fake-id" });
    expect(result.error).toBeTruthy();
    expect(recorder.requests).toHaveLength(1);
  });

  it("opens on consecutive physical failures and fails fast without calling the origin", async () => {
    const recorder = createDbRequestRecorder(() => ({ status: 503, body: { message: "service unavailable" } }));
    vi.stubGlobal("fetch", recorder.fetch);
    const db = client();
    await expect(read(db)).rejects.toBeDefined();
    await expect(read(db)).rejects.toBeDefined();
    await expect(read(db)).rejects.toBeDefined();
    expect(recorder.requests).toHaveLength(5);
  });
});

describe("admission and breaker state transitions", () => {
  it("shares a backend across paths while isolating unrelated backends", async () => {
    const first = supabaseTransportAdmission("https://first.invalid/rest/v1/workspaces");
    expect(supabaseTransportAdmission("https://first.invalid/rest/v1/projects")).toBe(first);
    const second = supabaseTransportAdmission("https://second.invalid");
    expect(second).not.toBe(first);
    const releaseA = await first.acquire(); const releaseB = await first.acquire();
    const releaseOther = await second.acquire(); releaseOther("success");
    releaseA("success"); releaseB("success");
  });

  it("admits interactive work before queued background work and releases once", async () => {
    const gate = createSupabaseTransportAdmission({ limit: 1 });
    const release = await gate.acquire();
    const order: string[] = [];
    const background = gate.acquire(undefined, "background").then((done) => { order.push("background"); done("success"); });
    const interactive = gate.acquire(undefined, "interactive").then((done) => { order.push("interactive"); done("success"); });
    release("success"); release("success");
    await Promise.all([background, interactive]);
    expect(order).toEqual(["interactive", "background"]);
  });

  it("times out queued admission and remains usable after release", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const gate = createSupabaseTransportAdmission({ limit: 1, maxWaitMs: 20 });
    const release = await gate.acquire();
    const waiting = expect(gate.acquire()).rejects.toBeInstanceOf(SupabaseAdmissionTimeoutError);
    await vi.advanceTimersByTimeAsync(20); await waiting;
    release("success");
    (await gate.acquire())("success");
  });

  it.each(["success", "failure"] as const)("allows exactly one half-open probe and handles %s", async (outcome) => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const gate = createSupabaseTransportAdmission({ failureThreshold: 2, cooldownMs: 100 });
    const failed = await gate.acquire(); await failed.dispatch(); failed("failure");
    const failedAgain = await gate.acquire(); await failedAgain.dispatch(); failedAgain("failure");
    await expect(gate.acquire()).rejects.toBeInstanceOf(SupabaseCircuitOpenError);
    await vi.advanceTimersByTimeAsync(100);
    const probe = await gate.acquire(); await probe.dispatch();
    const queued = await gate.acquire();
    let sent = false;
    const dispatch = queued.dispatch().then(() => { sent = true; }, (error: unknown) => error);
    await Promise.resolve(); expect(sent).toBe(false);
    probe(outcome);
    if (outcome === "failure") expect(await dispatch).toBeInstanceOf(SupabaseCircuitOpenError);
    else { await dispatch; expect(sent).toBe(true); }
    queued("success");
  });

  it("uses monotonic time for breaker cooldowns across a backward wall-clock jump", async () => {
    let monotonicNow = 0;
    let wallNow = 1_800_000;
    vi.spyOn(performance, "now").mockImplementation(() => monotonicNow);
    vi.spyOn(Date, "now").mockImplementation(() => wallNow);
    const gate = createSupabaseTransportAdmission({ failureThreshold: 1, cooldownMs: 100 });

    const failed = await gate.acquire();
    await failed.dispatch();
    failed("failure");

    wallNow -= 60 * 60 * 1_000;
    monotonicNow = 99;
    await expect(gate.acquire()).rejects.toBeInstanceOf(SupabaseCircuitOpenError);

    monotonicNow = 100;
    const probe = await gate.acquire();
    await probe.dispatch();
    probe("success");
  });

  it("machine admission fails transiently instead of dispatching without a slot", async () => {
    const slotDir = await mkdtemp(join(tmpdir(), "dbperf-admission-")); dirs.push(slotDir);
    const release = await acquireHydrateMachineSlot({ slotDir, slots: 1 });
    const error = await acquireHydrateMachineSlot({ slotDir, slots: 1, maxWaitMs: 0 }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(SupabaseAdmissionTimeoutError);
    expect(isTransientInfrastructureError(error)).toBe(true);
    await release.release();
    const next = await acquireHydrateMachineSlot({ slotDir, slots: 1 });
    expect(next.acquired).toBe(true); await next.release();
  });
});

describe("physical machine admission", () => {
  it("prioritizes an interactive waiter over a background waiter on disk", async () => {
    const slotDir = await mkdtemp(join(tmpdir(), "dbperf-priority-")); dirs.push(slotDir);
    const options = { slotDir, slots: 1, maxWaitMs: 2000, random: () => 0 };
    const held = await acquireHydrateMachineSlot(options);
    const order: string[] = [];
    const background = acquireHydrateMachineSlot({ ...options, priority: "background" }).then(async (slot) => {
      order.push("background"); await slot.release();
    });
    const interactive = acquireHydrateMachineSlot({ ...options, priority: "interactive" }).then(async (slot) => {
      order.push("interactive"); await slot.release();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await held.release();
    await Promise.all([background, interactive]);
    expect(order).toEqual(["interactive", "background"]);
  });

  it("shares admission with another process using the same slot directory", async () => {
    const slotDir = await mkdtemp(join(tmpdir(), "dbperf-process-")); dirs.push(slotDir);
    const first = await acquireHydrateMachineSlot({ slotDir, slots: 2 });
    const second = await acquireHydrateMachineSlot({ slotDir, slots: 2 });
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const source = new URL("../src/supabase/hydrate-politeness.ts", import.meta.url).href;
    const script = `import { acquireHydrateMachineSlot } from ${JSON.stringify(source)};
      try {
        const slot = await acquireHydrateMachineSlot({slotDir: process.argv[1], slots: 2, maxWaitMs: 0});
        console.log('acquired'); await slot.release();
      } catch (error) { console.log(error.code); }`;
    const probe = () => promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, slotDir]);
    try {
      expect((await probe()).stdout.trim()).toBe("supabase_admission_timeout");
      await first.release();
      expect((await probe()).stdout.trim()).toBe("acquired");
    } finally { await first.release(); await second.release(); }
  });

  it("counts actual timeout cancellation without leaving a request running", async () => {
    vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", "10");
    const recorder = createDbRequestRecorder();
    let active = 0;
    vi.stubGlobal("fetch", (async (input, init) => {
      await recorder.fetch(input, init);
      active++;
      try {
        await new Promise((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
          if (init!.signal!.aborted) reject(init!.signal!.reason);
        });
        throw new Error("unreachable");
      } finally { active--; }
    }) as typeof fetch);
    await expect(read()).rejects.toBeDefined();
    expect(recorder.requests).toHaveLength(2);
    expect(active).toBe(0);
  });
});

describe("admission crash recovery", () => {
  it("recovers a dead slot even when its previous reclaimer crashed", async () => {
    const slotDir = await mkdtemp(join(tmpdir(), "dbperf-reclaim-")); dirs.push(slotDir);
    const { writeFile, utimes } = await import("node:fs/promises");
    const slotPath = join(slotDir, "slot-0.lock");
    const guardPath = `${slotPath}.reclaim.lock`;
    for (const path of [slotPath, guardPath]) {
      await writeFile(path, JSON.stringify({ pid: 999_999_999, nonce: "fake-crashed-owner" }));
      await utimes(path, new Date(0), new Date(0));
    }
    const slot = await acquireHydrateMachineSlot({ slotDir, slots: 1, maxWaitMs: 0 });
    expect(slot.acquired).toBe(true);
    await slot.release();
  });
});


describe("review regressions: leases and pre-dispatch breaker state", () => {
  it.each(["reused-pid", "empty", "expired"])("reclaims a %s lease", async (kind) => {
    const slotDir = await mkdtemp(join(tmpdir(), "dbperf-lease-")); dirs.push(slotDir);
    const { writeFile, utimes } = await import("node:fs/promises");
    const path = join(slotDir, "slot-0.lock");
    await writeFile(path, kind === "empty" ? "" : JSON.stringify({ pid: process.pid, processStart: "previous-process" }));
    if (kind === "expired") await utimes(path, new Date(0), new Date(0));
    const slot = await acquireHydrateMachineSlot({ slotDir, slots: 1, maxWaitMs: kind === "empty" ? 2500 : 0, random: () => 0 });
    expect(slot.acquired).toBe(true);
    await slot.release();
  });

  it("renews a live lease and never removes its replacement when released", async () => {
    const slotDir = await mkdtemp(join(tmpdir(), "dbperf-renew-")); dirs.push(slotDir);
    const { stat, writeFile, readFile } = await import("node:fs/promises");
    const slot = await acquireHydrateMachineSlot({ slotDir, slots: 1, staleTtlMs: 120 });
    const before = (await stat(slot.slotPath!)).mtimeMs;
    await vi.waitFor(async () => expect((await stat(slot.slotPath!)).mtimeMs).toBeGreaterThan(before));
    await writeFile(slot.slotPath!, JSON.stringify({ token: "replacement" }));
    await slot.release();
    expect(JSON.parse(await readFile(slot.slotPath!, "utf8"))).toEqual({ token: "replacement" });
  });

  it("falls back to bounded local admission when its directory is unwritable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dbperf-unwritable-")); dirs.push(dir);
    const { writeFile } = await import("node:fs/promises");
    // ENOTDIR is deterministic even when the test runner is root (chmod is not).
    const slotDir = join(dir, "not-a-directory"); await writeFile(slotDir, "fixture");
    const warn = vi.fn();
    const one = await acquireHydrateMachineSlot({ slotDir, slots: 1, warn });
    expect(one.acquired).toBe(false);
    const blocked = acquireHydrateMachineSlot({ slotDir, slots: 1, warn, maxWaitMs: 10 });
    await expect(blocked).rejects.toMatchObject({ dispatched: false });
    await one.release();
    const next = await acquireHydrateMachineSlot({ slotDir, slots: 1, warn });
    expect(next.acquired).toBe(false); await next.release();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("preserves five attempts for a sole scope-read owner", async () => {
    const recorder = createDbRequestRecorder((request) => request.attempt < 5
      ? { status: 503, body: { message: "service unavailable" } } : undefined);
    vi.stubGlobal("fetch", recorder.fetch);
    const db = client();
    await expect(retryTransientRead(async () => {
      const { data, error } = await db.from("workspaces").select("id");
      if (error) throw error;
      return data;
    }, { retries: 4, baseMs: 0 })).resolves.toHaveLength(1);
    expect(recorder.requests).toHaveLength(5);
  });

  it("does not claim a probe during local contention or reopen on pre-dispatch cancellation", async () => {
    let now = 0;
    const gate = createSupabaseTransportAdmission({ limit: 2, failureThreshold: 1, cooldownMs: 10, now: () => now });
    const failure = await gate.acquire(); await failure.dispatch(); failure("failure");
    now = 10;
    const abort = new AbortController();
    const waitingForMachineSlot = await gate.acquire(abort.signal);
    abort.abort();
    await expect(waitingForMachineSlot.dispatch()).rejects.toBeDefined();
    waitingForMachineSlot("cancelled");
    const probe = await gate.acquire(); await probe.dispatch();
    const behind = await gate.acquire();
    let dispatched = false;
    const dispatch = behind.dispatch().then(() => { dispatched = true; });
    await Promise.resolve(); expect(dispatched).toBe(false);
    probe("success"); await dispatch; behind("success");
    const healthy = await gate.acquire(); await healthy.dispatch(); healthy("success");
  });
});


describe("pre-dispatch identity through real PostgREST", () => {
  it.each([0, 0.125, 1.5, 10])("preserves classification after SDK conversion and repository wrapping for a %sms wait", async (waitedMs) => {
    const recorder = createDbRequestRecorder(() => { throw new SupabaseAdmissionTimeoutError(waitedMs); });
    vi.stubGlobal("fetch", recorder.fetch);
    const { error } = await client().rpc("append_tool_call_receipt_atomic", {});
    expect(isSupabasePreDispatchError(error)).toBe(true);
    expect(isSupabasePreDispatchError(new Error(`receipt write failed: ${error!.message}`))).toBe(true);
    expect(isSupabasePreDispatchError(new Error("backend request timed out"))).toBe(false);
    expect(isSupabasePreDispatchError(new AggregateError([new SupabaseCircuitOpenError(), new TypeError("fetch failed")]))).toBe(false);
  });
});


it("keeps database writes working after a real EACCES from slot creation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dbperf-eacces-")); dirs.push(dir);
  const { chmod } = await import("node:fs/promises");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  await chmod(dir, 0o555);
  try {
    const script = `
      import { createSupabaseFetchWithTimeout } from './src/supabase/runtime-config.ts';
      let sent = 0;
      const request = createSupabaseFetchWithTimeout(async () => { sent++; return new Response('{}'); }, 1000, true);
      await request('https://fixture.invalid/rest/v1/rpc/write', { method: 'POST' });
      await request('https://fixture.invalid/rest/v1/rpc/write', { method: 'POST' });
      console.log(JSON.stringify({ sent }));
    `;
    const result = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      env: { ...process.env, SERAI_HYDRATE_SLOT_DIR: dir },
      ...(process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {})
    });
    expect(JSON.parse(result.stdout)).toEqual({ sent: 2 });
    expect(result.stderr.match(/using process-local admission/g)).toHaveLength(1);
  } finally { await chmod(dir, 0o755); }
}, 15_000);


describe("outbox pre-dispatch accounting", () => {
  it("keeps a never-sent write pending across seven actual admission timeouts", async () => {
    const { createHash } = await import("node:crypto");
    const { appendOutboxRecord, drainOutbox, readOutboxRecords, readOutboxRetryState, readOutboxDeadLetters } = await import("../src/store/mirror.js");
    const { InMemoryHubStore, createEmptyDataset } = await import("../src/store.js");
    const { createReceipt } = await import("../src/receipt.js");
    const dir = await mkdtemp(join(tmpdir(), "dbperf-outbox-")); dirs.push(dir);
    const root = join(dir, "slots"); vi.stubEnv("SERAI_HYDRATE_SLOT_DIR", root);
    vi.stubEnv("SERAI_HYDRATE_SLOT_MAX_WAIT_MS", "0");
    const slotDir = join(root, "transport", createHash("sha256").update(DB_FIXTURE_URL).digest("hex").slice(0, 24));
    const slots = await Promise.all([acquireHydrateMachineSlot({ slotDir, slots: 2 }), acquireHydrateMachineSlot({ slotDir, slots: 2 })]);
    const recorder = createDbRequestRecorder(); vi.stubGlobal("fetch", recorder.fetch);
    const db = client();
    const target = new InMemoryHubStore(createEmptyDataset());
    const receipt = createReceipt({ workspaceId: "ws_fixture", actorId: "actor_fixture", toolName: "fixture.write", riskLevel: "write", status: "planned", input: {} });
    appendOutboxRecord(dir, "appendReceipt", [receipt]);
    try {
      for (let i = 0; i < 7; i++) {
        const result = await drainOutbox(dir, target, async () => {
          const { error } = await db.rpc("append_tool_call_receipt_atomic", {});
          if (error) throw new Error(`receipt append failed: ${error.message}`);
        });
        expect(result.deferred).toBe(true);
        expect(readOutboxRetryState(dir).entries).toEqual([]);
        expect(readOutboxDeadLetters(dir)).toEqual([]);
        expect(readOutboxRecords(dir)).toHaveLength(1);
      }
      expect(recorder.requests).toHaveLength(0);
    } finally { await Promise.all(slots.map((slot) => slot.release())); }
  });

  it.each(["timeout", "circuit"])("preserves existing attempts on replay-level %s failures", async (mode) => {
    const { appendOutboxRecord, drainOutbox, readOutboxRecords, readOutboxRetryState, readOutboxDeadLetters } = await import("../src/store/mirror.js");
    const { InMemoryHubStore, createEmptyDataset } = await import("../src/store.js");
    const { createReceipt } = await import("../src/receipt.js");
    const dir = await mkdtemp(join(tmpdir(), "dbperf-replay-")); dirs.push(dir);
    class UnavailableStore extends InMemoryHubStore {
      failure: Error = new TypeError("fetch failed");
      override appendReceipt(_receipt: ReturnType<typeof createReceipt>): ReturnType<typeof createReceipt> { throw this.failure; }
    }
    const target = new UnavailableStore(createEmptyDataset());
    const receipt = createReceipt({ workspaceId: "ws_fixture", actorId: "actor_fixture", toolName: "fixture.write", riskLevel: "write", status: "planned", input: {} });
    appendOutboxRecord(dir, "appendReceipt", [receipt]);
    await drainOutbox(dir, target);
    const prior = readOutboxRetryState(dir);
    expect(prior.entries[0]?.attempts).toBe(1);
    target.failure = mode === "timeout" ? new SupabaseAdmissionTimeoutError(10) : new SupabaseCircuitOpenError();
    for (let i = 0; i < 7; i++) {
      expect((await drainOutbox(dir, target)).deferred).toBe(true);
      expect(readOutboxRetryState(dir)).toEqual(prior);
      expect(readOutboxDeadLetters(dir)).toEqual([]);
      expect(readOutboxRecords(dir)).toHaveLength(1);
    }
  });
});
