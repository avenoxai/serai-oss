import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { CliProblem } from "../src/cli-problem.js";
import { invokeToolExitStatus } from "../src/dispatch/helpers.js";
import {
  attachDurableWriteProblem,
  beginIdempotencyKeyCapture,
  classifyDurableWrite,
  committedWriteReferences,
  consumeDeclaredIdempotencyKey,
  declareIdempotencyKey,
  deriveSafeToRetry,
  executeWithHonestWrites,
  hasDeferredWrite,
  type DurableWriteState,
  type TrackedWriteBatchSnapshot
} from "../src/dispatch/honest-writes.js";

type Outcome = "pending" | "succeeded" | "failed" | "skipped";

function snapshot(...outcomes: Outcome[]): TrackedWriteBatchSnapshot {
  return {
    outcomes: outcomes.map((outcome, index) => ({ sequence: index + 1, outcome }))
  };
}

function transientFailure(): Error {
  return Object.assign(new Error("supabase 503: service unavailable"), { transient: true });
}

function permanentFailure(): Error {
  return Object.assign(new Error("row violates check constraint"), { transient: false });
}

describe("classifyDurableWrite", () => {
  it("returns unknown without a snapshot", () => {
    expect(classifyDurableWrite(undefined)).toBe("unknown");
    expect(classifyDurableWrite(undefined, transientFailure())).toBe("unknown");
  });

  it.each<[DurableWriteState, Outcome[], Error | undefined, string]>([
    ["committed", ["succeeded"], undefined, "single success"],
    ["committed", ["succeeded", "succeeded"], undefined, "all succeeded"],
    ["partial", ["succeeded", "failed"], permanentFailure(), "mixed with permanent failure"],
    // Regression (S0): a transient infrastructure failure must narrow the verdict to
    // partial, never erase writes that provably committed.
    ["partial", ["succeeded", "failed"], transientFailure(), "mixed with transient failure"],
    // Regression (S0): an unsettled sibling write must not mask proven successes either.
    ["partial", ["succeeded", "pending"], undefined, "mixed with pending settlement"],
    ["partial", ["succeeded", "skipped"], undefined, "mixed with skipped write"],
    ["unknown", ["pending"], undefined, "only pending"],
    ["unknown", ["pending", "failed"], permanentFailure(), "pending beside failure"],
    ["unknown", ["failed"], transientFailure(), "transient failure may have landed server-side"],
    ["not-committed", ["failed"], permanentFailure(), "permanent failure is a verdict"],
    ["not-committed", ["failed"], undefined, "failure without an error object"],
    ["not-committed", ["failed", "skipped"], permanentFailure(), "failed plus skipped"],
    ["not-committed", [], undefined, "empty batch tracked no writes"]
  ])("returns %s for %s (%s / %s)", (expected, outcomes, failure) => {
    expect(classifyDurableWrite(snapshot(...outcomes), failure)).toBe(expected);
  });
});

describe("deriveSafeToRetry", () => {
  it.each<[DurableWriteState, boolean, boolean | undefined]>([
    ["unknown", true, undefined],
    ["unknown", false, undefined],
    ["not-committed", true, true],
    ["not-committed", false, true],
    ["committed", true, true],
    ["committed", false, false],
    ["partial", true, true],
    ["partial", false, false]
  ])("%s with idempotencyKey=%s -> %s", (state, hasKey, expected) => {
    expect(deriveSafeToRetry(state, hasKey)).toBe(expected);
  });

  it("rejects an identical retry after a deterministic pre-dispatch failure", () => {
    expect(deriveSafeToRetry("not-committed", false, {
      failure: new Error("Scratchpad body must be at most 32768 UTF-8 bytes."),
      dispatched: false
    })).toBe(false);
  });

  it("allows a retry after a transient pre-dispatch failure", () => {
    expect(deriveSafeToRetry("not-committed", false, {
      failure: transientFailure(),
      dispatched: false
    })).toBe(true);
  });
});

describe("committedWriteReferences", () => {
  it("extracts the registered receipt envelope", () => {
    expect(committedWriteReferences({
      receipt: { id: "receipt-1", toolName: "hub_record_receipt" }
    }, "receipt")).toEqual([
      {
        source: "typed",
        kind: "receipt",
        id: "receipt-1",
        label: "hub_record_receipt"
      }
    ]);
  });

  it("extracts the registered worklog append envelope", () => {
    expect(committedWriteReferences({
      entry: { id: "entry-1", title: "Recorded decision" },
      receipt: { id: "receipt-1", toolName: "hub_append_worklog" },
      idempotencyKey: "worklog-reconcile:entry-1:receipt-1"
    }, "log")).toEqual([
      { source: "typed", kind: "entry", id: "entry-1" },
      {
        source: "typed",
        kind: "receipt",
        id: "receipt-1",
        label: "hub_append_worklog"
      }
    ]);
  });

  it("extracts the registered task envelope", () => {
    expect(committedWriteReferences({
      items: [
        { task: { id: "task-1", description: "first" } },
        { task: { id: "task-2", description: "second" } }
      ]
    }, "delegate-batch")).toEqual([
      { source: "typed", kind: "task", id: "task-1" },
      { source: "typed", kind: "task", id: "task-2" }
    ]);
  });

  it("extracts the registered document envelope and ignores sibling write artifacts", () => {
    expect(committedWriteReferences({
      document: { id: "doc-1", title: "Typed attribution" },
      revision: { id: "revision-guess" },
      chunks: [{ id: "chunk-guess" }]
    }, "document-create")).toEqual([
      {
        source: "typed",
        kind: "document",
        id: "doc-1",
        label: "Typed attribution"
      }
    ]);
  });

  it("extracts the registered memory envelope", () => {
    expect(committedWriteReferences({
      memory: { id: "memory-1", subject: "stable preference" }
    }, "memory:record")).toEqual([
      {
        source: "typed",
        kind: "memory",
        id: "memory-1",
        label: "stable preference"
      }
    ]);
  });

  it("extracts registered scratchpad records and their receipts", () => {
    expect(committedWriteReferences({
      notes: [
        { id: "note-1", title: "first finding" },
        { id: "note-2", title: "second finding" }
      ],
      receipts: [
        { id: "receipt-1", toolName: "hub_scratchpad_resolve" },
        { id: "receipt-2", toolName: "hub_scratchpad_resolve" }
      ]
    }, "scratchpad:resolve")).toEqual([
      {
        source: "typed",
        kind: "scratchpad",
        id: "note-1",
        label: "first finding"
      },
      {
        source: "typed",
        kind: "scratchpad",
        id: "note-2",
        label: "second finding"
      },
      {
        source: "typed",
        kind: "receipt",
        id: "receipt-1",
        label: "hub_scratchpad_resolve"
      },
      {
        source: "typed",
        kind: "receipt",
        id: "receipt-2",
        label: "hub_scratchpad_resolve"
      }
    ]);
  });

  it("extracts the registered skill envelope and deduplicates its aliases", () => {
    const skill = { id: "skill-1", name: "Typed Writes" };
    expect(committedWriteReferences({ skill, candidate: skill }, "skill")).toEqual([
      {
        source: "typed",
        kind: "skill",
        id: "skill-1",
        label: "Typed Writes"
      }
    ]);
  });

  it("returns honest empty references for unknown verbs and unregistered fields", () => {
    expect(committedWriteReferences({
      document: { id: "doc-guess" },
      arbitrary: { nested: { id: "nested-guess" } }
    }, "unknown-write")).toEqual([]);
    expect(committedWriteReferences({
      arbitrary: { receipt: { id: "nested-receipt-guess" } },
      id: "top-level-guess"
    }, "receipt")).toEqual([]);
    expect(committedWriteReferences({ id: "default-kind-guess" })).toEqual([]);
  });

  it("ignores malformed registered reference fields", () => {
    expect(committedWriteReferences(undefined, "receipt")).toEqual([]);
    expect(committedWriteReferences({}, "receipt")).toEqual([]);
    expect(committedWriteReferences({ receipt: { id: "   " } }, "receipt")).toEqual([]);
    expect(committedWriteReferences({ receipt: { id: 42 } }, "receipt")).toEqual([]);
    expect(committedWriteReferences({ receipt: [] }, "receipt")).toEqual([]);
  });

  it("does not traverse deeply nested or cyclic payloads", () => {
    const cyclic: Record<string, unknown> = { nested: { id: "cycle-guess" } };
    cyclic.self = cyclic;
    expect(committedWriteReferences(cyclic, "receipt")).toEqual([]);
    expect(committedWriteReferences({
      a: { b: { c: { d: { e: { f: { g: { id: "deep-guess" } } } } } } }
    }, "document-create")).toEqual([]);
  });

  it("keeps every explicitly typed batch reference without a heuristic harvest cap", () => {
    const items = Array.from({ length: 70 }, (_, index) => ({
      task: { id: `task-${index}` }
    }));
    const references = committedWriteReferences({ items }, "delegate-batch");
    expect(references).toHaveLength(70);
    expect(references.at(-1)).toEqual({
      source: "typed",
      kind: "task",
      id: "task-69"
    });
  });
});

describe("executeWithHonestWrites", () => {
  it("returns a plain success with an unknown envelope when nothing is tracked", async () => {
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ ok: true }),
      flushUnlessFinalized: async () => {}
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.recovered).toBe(false);
    expect(execution.durableWrite).toEqual({ durableWrite: "unknown", committed: [] });
    expect(execution.durableWrite).not.toHaveProperty("reconcile");
    expect(execution.durableWrite).not.toHaveProperty("safeToRetry");
  });

  it("promotes payload references to committed when every tracked write succeeded", async () => {
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ document: { id: "doc-1", title: "Committed document" } }),
      flushUnlessFinalized: async () => {},
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "succeeded"),
      defaultKind: "document-create"
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.durableWrite?.durableWrite).toBe("committed");
    expect(execution.durableWrite?.committed).toEqual([
      {
        source: "typed",
        kind: "document",
        id: "doc-1",
        label: "Committed document"
      }
    ]);
  });

  it("recovers a partial batch under a transient flush failure and preserves reconciliation ids", async () => {
    // Regression (S0): before the classifier fix this scenario settled "unknown",
    // dropped to the failure path, and threw the surviving ids away.
    let flushCalls = 0;
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({
        items: [{ task: { id: "task-1" } }, { task: { id: "task-2" } }]
      }),
      flushUnlessFinalized: async () => {
        flushCalls += 1;
        if (flushCalls === 1) throw transientFailure();
      },
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "failed"),
      defaultKind: "delegate-batch"
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.recovered).toBe(true);
    expect(execution.durableWrite?.durableWrite).toBe("partial");
    expect(execution.durableWrite?.committed).toEqual([]);
    expect(execution.durableWrite?.reconcile).toEqual([
      { source: "typed", kind: "task", id: "task-1" },
      { source: "typed", kind: "task", id: "task-2" }
    ]);
    const payload = execution.payload as Record<string, unknown>;
    expect(payload.durableWrite).toBe("partial");
    expect(payload.reconcile).toEqual(execution.durableWrite?.reconcile);
    expect(String(payload.warning)).toMatch(/unconfirmed reference\(s\) under 'reconcile'/);
    expect(execution.durableWrite?.safeToRetry).toBe(false);
  });

  // The dispatcher sets a governed verb's exit status while the handler runs, then applies it after
  // this boundary returns. That only holds on the recovered path if recovery means "the handler ran
  // in this process and its payload survived", never "a stored payload was replayed instead".
  it.each([
    ["needs_approval", 1],
    ["blocked", 1],
    ["failed", 1],
    ["executed", 0]
  ] as const)("recovers a governed %s payload only after running its dispatch once, exit status %i", async (decision, expected) => {
    let dispatchCalls = 0;
    let statusSetDuringDispatch: 0 | 1 | undefined;
    let flushCalls = 0;
    const execution = await executeWithHonestWrites({
      dispatch: async () => {
        dispatchCalls += 1;
        const envelope = { decision, receipt: { id: "receipt-governed-1" } };
        statusSetDuringDispatch = invokeToolExitStatus(envelope);
        return envelope;
      },
      flushUnlessFinalized: async () => {
        flushCalls += 1;
        if (flushCalls === 1) throw transientFailure();
      },
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "failed"),
      idempotencyKey: "governed-replay-key",
      defaultKind: "memory:record"
    });

    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.recovered).toBe(true);
    expect(dispatchCalls).toBe(1);
    expect(statusSetDuringDispatch).toBe(expected);
    // The recovery fields are spread over the envelope; the decision is still the one dispatch saw.
    expect((execution.payload as Record<string, unknown>).decision).toBe(decision);
    expect((execution.payload as Record<string, unknown>).durableWrite).toBe("partial");
    expect(invokeToolExitStatus(execution.payload)).toBe(expected);
  });

  it("never reports a recovered write for a dispatch that did not return", async () => {
    const execution = await executeWithHonestWrites({
      dispatch: async () => { throw transientFailure(); },
      flushUnlessFinalized: async () => {},
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "succeeded"),
      idempotencyKey: "governed-replay-key",
      defaultKind: "memory:record"
    });

    expect(execution.status).toBe("failure");
    expect("recovered" in execution).toBe(false);
  });

  it("marks a partial recovery safe to retry when a stable idempotency key exists", async () => {
    let flushCalls = 0;
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ records: [{ id: "r-1" }] }),
      flushUnlessFinalized: async () => {
        flushCalls += 1;
        if (flushCalls === 1) throw transientFailure();
      },
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "failed"),
      idempotencyKey: "stable-key"
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.durableWrite?.safeToRetry).toBe(true);
  });

  it("wraps a non-record payload before attaching recovery evidence", async () => {
    let flushCalls = 0;
    const execution = await executeWithHonestWrites({
      dispatch: async () => "plain-result",
      flushUnlessFinalized: async () => {
        flushCalls += 1;
        if (flushCalls === 1) throw transientFailure();
      },
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "failed")
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    const payload = execution.payload as unknown as Record<string, unknown>;
    expect(payload.result).toBe("plain-result");
    expect(payload.durableWrite).toBe("partial");
    expect(typeof payload.warning).toBe("string");
  });

  it("marks a deterministic pre-dispatch rejection unsafe and preserves the offending bound", async () => {
    const failure = new Error("Scratchpad body must be at most 32768 UTF-8 bytes.");
    const execution = await executeWithHonestWrites({
      dispatch: async () => {
        throw failure;
      },
      flushUnlessFinalized: async () => {},
      beginTracking: () => "token",
      consumeTracking: () => snapshot("failed", "failed")
    });
    expect(execution.status).toBe("failure");
    if (execution.status !== "failure") throw new Error("unreachable");
    expect(execution.error).toBe(failure);
    expect(execution.durableWrite.durableWrite).toBe("not-committed");
    expect(execution.durableWrite.safeToRetry).toBe(false);
    expect(execution.error).toMatchObject({ message: "Scratchpad body must be at most 32768 UTF-8 bytes." });
    expect(execution.durableWrite).not.toHaveProperty("reconcile");
  });

  it("marks a transient pre-dispatch rejection safe to retry", async () => {
    const failure = transientFailure();
    const execution = await executeWithHonestWrites({
      dispatch: async () => {
        throw failure;
      },
      flushUnlessFinalized: async () => {},
      beginTracking: () => "token",
      consumeTracking: () => snapshot()
    });
    expect(execution.status).toBe("failure");
    if (execution.status !== "failure") throw new Error("unreachable");
    expect(execution.durableWrite).toMatchObject({
      durableWrite: "not-committed",
      safeToRetry: true
    });
  });

  it("returns an unknown-envelope failure without tracking and omits safeToRetry", async () => {
    const execution = await executeWithHonestWrites({
      dispatch: async () => {
        throw permanentFailure();
      },
      flushUnlessFinalized: async () => {}
    });
    expect(execution.status).toBe("failure");
    if (execution.status !== "failure") throw new Error("unreachable");
    expect(execution.durableWrite.durableWrite).toBe("unknown");
    expect(execution.durableWrite).not.toHaveProperty("safeToRetry");
  });

  it("does not fail a clean command when consuming the tracker throws", async () => {
    // Regression: a broken tracker previously became the command error and threw
    // away a payload whose dispatch and flush had both already succeeded.
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ ok: true }),
      flushUnlessFinalized: async () => {},
      beginTracking: () => "token",
      consumeTracking: () => {
        throw new Error("tracker exploded");
      }
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.recovered).toBe(false);
    expect(execution.payload).toEqual({ ok: true });
    expect(execution.durableWrite?.durableWrite).toBe("unknown");
  });

  it("derives the idempotency key from the payload when flags carry none", async () => {
    let flushCalls = 0;
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ idempotencyKey: "from-payload", records: [{ id: "r-1" }] }),
      flushUnlessFinalized: async () => {
        flushCalls += 1;
        if (flushCalls === 1) throw transientFailure();
      },
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "failed")
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.durableWrite?.safeToRetry).toBe(true);
  });
});

// Regression (2026-08-14, hub tool issue 5e10b119): `hub task ask --wait` failed with
// `durableWrite=partial, safeToRetry=false` even though the handler had minted its own
// idempotency key — telling a blocked delegate its only escalation channel was unsafe to
// replay. `--idempotencyKey` was the only key the dispatch boundary could see; a key minted
// inside the handler now reaches the envelope through the capture seam.
describe("handler-declared idempotency key", () => {
  beforeEach(() => {
    beginIdempotencyKeyCapture();
  });
  afterEach(() => {
    beginIdempotencyKeyCapture();
  });

  it("marks a partial batch safe to retry when the handler minted the key", async () => {
    let flushCalls = 0;
    const execution = await executeWithHonestWrites({
      dispatch: async () => {
        declareIdempotencyKey("handler-minted-key");
        return { records: [{ id: "r-1" }] };
      },
      flushUnlessFinalized: async () => {
        flushCalls += 1;
        if (flushCalls === 1) throw transientFailure();
      },
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "failed"),
      beginIdempotencyCapture: beginIdempotencyKeyCapture,
      consumeIdempotencyCapture: consumeDeclaredIdempotencyKey
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.durableWrite?.durableWrite).toBe("partial");
    expect(execution.durableWrite?.committed).toEqual([]);
    expect(execution.durableWrite?.safeToRetry).toBe(true);
    // safeToRetry is only honest if the caller can REPRODUCE the key. Without the echo an
    // out-of-process re-run mints a fresh randomUUID and double-posts, which is precisely the
    // outcome the key exists to prevent (rev-task-ask-fk.md §8.3).
    expect(execution.durableWrite?.idempotencyKey).toBe("handler-minted-key");
    expect(execution.durableWrite?.retryWith).toBe("--idempotencyKey handler-minted-key");
  });

  it("reaches the envelope when the handler declares the key and then throws", async () => {
    const failure = permanentFailure();
    const execution = await executeWithHonestWrites({
      dispatch: async () => {
        declareIdempotencyKey("handler-minted-key");
        throw failure;
      },
      flushUnlessFinalized: async () => {},
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "failed"),
      beginIdempotencyCapture: beginIdempotencyKeyCapture,
      consumeIdempotencyCapture: consumeDeclaredIdempotencyKey
    });
    expect(execution.status).toBe("failure");
    if (execution.status !== "failure") throw new Error("unreachable");
    expect(execution.durableWrite.durableWrite).toBe("partial");
    expect(execution.durableWrite.safeToRetry).toBe(true);
    expect(execution.durableWrite.idempotencyKey).toBe("handler-minted-key");
    expect(execution.durableWrite.retryWith).toBe("--idempotencyKey handler-minted-key");
  });

  it("never claims safeToRetry without echoing the key that makes the retry safe", async () => {
    // The invariant that keeps the flag from becoming a lie: any envelope asserting
    // safeToRetry:true on a not-fully-committed batch MUST carry a reproducible key.
    for (const declared of [undefined, "declared-key"]) {
      beginIdempotencyKeyCapture();
      const execution = await executeWithHonestWrites({
        dispatch: async () => {
          if (declared) declareIdempotencyKey(declared);
          return { records: [{ id: "r-1" }] };
        },
        flushUnlessFinalized: async () => {
          throw transientFailure();
        },
        beginTracking: () => "token",
        consumeTracking: () => snapshot("succeeded", "failed"),
        beginIdempotencyCapture: beginIdempotencyKeyCapture,
        consumeIdempotencyCapture: consumeDeclaredIdempotencyKey
      });
      const envelope = execution.status === "success" ? execution.durableWrite : execution.durableWrite;
      expect(envelope?.durableWrite).not.toBe("committed");
      if (envelope?.safeToRetry === true) {
        expect(typeof envelope.idempotencyKey).toBe("string");
        expect(envelope.idempotencyKey).toBe(declared);
      } else {
        expect(envelope?.idempotencyKey).toBeUndefined();
      }
    }
  });

  it("omits the echo on a fully committed batch (nothing to replay)", async () => {
    const execution = await executeWithHonestWrites({
      dispatch: async () => {
        declareIdempotencyKey("handler-minted-key");
        return { records: [{ id: "r-1" }] };
      },
      flushUnlessFinalized: async () => {},
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded"),
      beginIdempotencyCapture: beginIdempotencyKeyCapture,
      consumeIdempotencyCapture: consumeDeclaredIdempotencyKey
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.durableWrite?.durableWrite).toBe("committed");
    expect(execution.durableWrite).not.toHaveProperty("idempotencyKey");
    expect(execution.durableWrite).not.toHaveProperty("retryWith");
  });

  it("lets an explicit --idempotencyKey win over the handler declaration", async () => {
    let flushCalls = 0;
    const execution = await executeWithHonestWrites({
      dispatch: async () => {
        declareIdempotencyKey("handler-minted-key");
        return { records: [{ id: "r-1" }] };
      },
      flushUnlessFinalized: async () => {
        flushCalls += 1;
        if (flushCalls === 1) throw transientFailure();
      },
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "failed"),
      idempotencyKey: "flag-key",
      beginIdempotencyCapture: beginIdempotencyKeyCapture,
      consumeIdempotencyCapture: consumeDeclaredIdempotencyKey
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.durableWrite?.safeToRetry).toBe(true);
  });

  it("does not leak a previous command's declared key into the next command", async () => {
    declareIdempotencyKey("stale-key-from-a-previous-command");
    let flushCalls = 0;
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ records: [{ id: "r-1" }] }),
      flushUnlessFinalized: async () => {
        flushCalls += 1;
        if (flushCalls === 1) throw transientFailure();
      },
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "failed"),
      beginIdempotencyCapture: beginIdempotencyKeyCapture,
      consumeIdempotencyCapture: consumeDeclaredIdempotencyKey
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.durableWrite?.safeToRetry).toBe(false);
  });

  it.each([undefined, "", "   "])(
    "treats a blank declaration (%p) as no key, so the envelope stays conservative",
    async (value) => {
      let flushCalls = 0;
      const execution = await executeWithHonestWrites({
        dispatch: async () => {
          declareIdempotencyKey(value);
          return { records: [{ id: "r-1" }] };
        },
        flushUnlessFinalized: async () => {
          flushCalls += 1;
          if (flushCalls === 1) throw transientFailure();
        },
        beginTracking: () => "token",
        consumeTracking: () => snapshot("succeeded", "failed"),
        beginIdempotencyCapture: beginIdempotencyKeyCapture,
        consumeIdempotencyCapture: consumeDeclaredIdempotencyKey
      });
      expect(execution.status).toBe("success");
      if (execution.status !== "success") throw new Error("unreachable");
      expect(execution.durableWrite?.safeToRetry).toBe(false);
      expect(execution.durableWrite).not.toHaveProperty("idempotencyKey");
    }
  );

  it("does not fail a command when the capture seam throws", async () => {
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ ok: true }),
      flushUnlessFinalized: async () => {},
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded"),
      consumeIdempotencyCapture: () => {
        throw new Error("capture exploded");
      }
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.durableWrite?.durableWrite).toBe("committed");
  });
});

// A skipped write never reached the database; a rejected one did. The store logs the reason to
// stderr only (supabase-store `enqueue`), and classifyDurableWrite folds both into "partial", so
// without this flag an agent reading --json cannot tell them apart (rev-task-ask-fk-r2.md F5).
describe("deferred-write signal", () => {
  it("marks the envelope deferred when a write was skipped behind a failed prerequisite", async () => {
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ records: [{ id: "r-1" }] }),
      flushUnlessFinalized: async () => {
        throw permanentFailure();
      },
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "failed", "skipped")
    });
    const envelope = execution.status === "success" ? execution.durableWrite : execution.durableWrite;
    expect(envelope?.durableWrite).toBe("partial");
    expect(envelope?.deferred).toBe(true);
  });

  it("omits the flag when every failure was attempted and rejected", async () => {
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ records: [{ id: "r-1" }] }),
      flushUnlessFinalized: async () => {
        throw permanentFailure();
      },
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded", "failed")
    });
    const envelope = execution.status === "success" ? execution.durableWrite : execution.durableWrite;
    expect(envelope?.durableWrite).toBe("partial");
    expect(envelope).not.toHaveProperty("deferred");
  });

  it("omits the flag on a clean batch", async () => {
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ records: [{ id: "r-1" }] }),
      flushUnlessFinalized: async () => {},
      beginTracking: () => "token",
      consumeTracking: () => snapshot("succeeded")
    });
    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.durableWrite?.durableWrite).toBe("committed");
    expect(execution.durableWrite).not.toHaveProperty("deferred");
  });

  it.each<[boolean, Parameters<typeof snapshot>]>([
    [true, ["skipped"]],
    [true, ["failed", "skipped"]],
    [false, ["failed"]],
    [false, ["pending"]]
  ])("reports deferred=%s for %j", (expected, outcomes) => {
    expect(hasDeferredWrite(snapshot(...outcomes))).toBe(expected);
  });

  it("reports no deferral without a tracker snapshot", () => {
    expect(hasDeferredWrite(undefined)).toBe(false);
  });
});

describe("attachDurableWriteProblem", () => {
  it("spreads the full envelope, including reconcile evidence, onto the problem", () => {
    const problem: CliProblem = { code: "command_error", message: "boom", retryable: false };
    const attached = attachDurableWriteProblem(problem, {
      durableWrite: "partial",
      committed: [],
      reconcile: [{ source: "typed", kind: "document", id: "doc-1" }],
      safeToRetry: false
    });
    expect(attached.durableWrite).toBe("partial");
    expect(attached.committed).toEqual([]);
    expect(attached.reconcile).toEqual([
      { source: "typed", kind: "document", id: "doc-1" }
    ]);
    expect(attached.safeToRetry).toBe(false);
    expect(attached.code).toBe("command_error");
  });
});
