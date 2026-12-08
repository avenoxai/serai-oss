import { describe, expect, it, vi } from "vitest";
import type { GraphSnapshot } from "../lib/dao/graph";
import { completeGraphVersionHeads } from "../app/app/graph/graph-client";

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const partialAuthority = { status: "partial", proof: "rls-visible-set", resourceScopeBindings: "current-target-rls", unprovenResourcesOmitted: true } as const;
const completeAuthority = { status: "complete", proof: "rls-visible-set", resourceScopeBindings: "current-target-rls", unprovenResourcesOmitted: false } as const;

function snapshot(cursor?: string, heads: Record<string, string> = { [`document:${U(1)}`]: U(101) }, workspaceId = "ws-a", projectId = "project-a"): GraphSnapshot {
  return {
    workspaceId, projectId,
    head: {
      latestWarRoomSequence: 0,
      resourceVersionHeads: heads,
      resourceVersionHeadsAuthority: cursor ? partialAuthority : completeAuthority,
      resourceVersionHeadsContinuation: cursor ? { status: "incomplete", nextCursor: cursor } : { status: "complete" }
    },
    nodes: [], edges: [],
    live: {} as GraphSnapshot["live"],
    layout: {} as GraphSnapshot["layout"]
  };
}

function page(heads: Record<string, string>, cursor?: string) {
  return {
    resourceVersionHeads: heads,
    resourceVersionHeadsAuthority: cursor ? partialAuthority : completeAuthority,
    resourceVersionHeadsContinuation: cursor ? { status: "incomplete", nextCursor: cursor } : { status: "complete" }
  };
}

const response = (body: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("GraphClient version-head completion", () => {
  it("fetches pages serially and commits one validated final map", async () => {
    let active = 0; let maxActive = 0;
    const bodies = [
      page({ [`document:${U(2)}`]: U(102) }, "cursor-two-opaque-token"),
      page({ [`document:${U(3)}`]: U(103) })
    ];
    const fetcher = vi.fn(async () => {
      active += 1; maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return response(bodies.shift());
    });
    const result = await completeGraphVersionHeads({
      base: snapshot("cursor-one-opaque-token"), signal: new AbortController().signal, fetcher
    });
    expect(result.status).toBe("complete");
    expect(result.status === "complete" && result.snapshot.head.resourceVersionHeads).toEqual({
      [`document:${U(1)}`]: U(101), [`document:${U(2)}`]: U(102), [`document:${U(3)}`]: U(103)
    });
    expect(maxActive).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("discards a stale accumulator and restarts from a fresh page one at most twice", async () => {
    const replacement = snapshot("replacement-cursor-token", { [`document:${U(10)}`]: U(110) });
    const fetcher = vi.fn()
      .mockResolvedValueOnce(response({ error: "stale_continuation" }, 409))
      .mockResolvedValueOnce(response({ snapshot: replacement }))
      .mockResolvedValueOnce(response(page({ [`document:${U(11)}`]: U(111) })));
    const onRestart = vi.fn();
    const result = await completeGraphVersionHeads({
      base: snapshot("cursor-one-opaque-token"), signal: new AbortController().signal, fetcher, onRestart
    });
    expect(onRestart).toHaveBeenCalledWith(replacement);
    expect(result.status === "complete" && result.snapshot.head.resourceVersionHeads).toEqual({
      [`document:${U(10)}`]: U(110), [`document:${U(11)}`]: U(111)
    });

    const churnFetcher = vi.fn()
      .mockResolvedValueOnce(response({}, 409)).mockResolvedValueOnce(response({ snapshot: snapshot("restart-one-cursor") }))
      .mockResolvedValueOnce(response({}, 409)).mockResolvedValueOnce(response({ snapshot: snapshot("restart-two-cursor") }))
      .mockResolvedValueOnce(response({}, 409));
    expect(await completeGraphVersionHeads({
      base: snapshot("cursor-one-opaque-token"), signal: new AbortController().signal, fetcher: churnFetcher
    })).toEqual({ status: "partial" });
    expect(churnFetcher).toHaveBeenCalledTimes(5);
  });

  it("retries the same transient cursor twice and stops after bounded exhaustion", async () => {
    const successfulFetcher = vi.fn()
      .mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response({}, 429, { "Retry-After": "0" }))
      .mockResolvedValueOnce(response(page({ [`document:${U(2)}`]: U(102) })));
    const success = await completeGraphVersionHeads({
      base: snapshot("cursor-one-opaque-token"), signal: new AbortController().signal, fetcher: successfulFetcher
    });
    expect(success.status).toBe("complete");
    expect(successfulFetcher).toHaveBeenCalledTimes(3);

    const exhaustedFetcher = vi.fn(async () => response({}, 503));
    const exhausted = await completeGraphVersionHeads({
      base: snapshot("cursor-one-opaque-token"), signal: new AbortController().signal, fetcher: exhaustedFetcher
    });
    expect(exhausted).toEqual({ status: "partial" });
    expect(exhaustedFetcher).toHaveBeenCalledTimes(3);
  });

  it("restarts on a conflicting duplicate and never certifies partial without a cursor", async () => {
    const replacement = snapshot(undefined, { [`document:${U(1)}`]: U(999) });
    const fetcher = vi.fn()
      .mockResolvedValueOnce(response(page({ [`document:${U(1)}`]: U(202) })))
      .mockResolvedValueOnce(response({ snapshot: replacement }));
    const restarted = await completeGraphVersionHeads({
      base: snapshot("cursor-one-opaque-token"), signal: new AbortController().signal, fetcher
    });
    expect(restarted.status === "complete" && restarted.snapshot.head.resourceVersionHeads).toEqual(replacement.head.resourceVersionHeads);

    const malformed = snapshot("cursor-one-opaque-token");
    malformed.head.resourceVersionHeadsContinuation = { status: "incomplete" };
    expect(await completeGraphVersionHeads({ base: malformed, signal: new AbortController().signal, fetcher: vi.fn() }))
      .toEqual({ status: "partial" });
  });

  it("cancels an in-flight old generation and binds every request to the base scope", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    const pending = completeGraphVersionHeads({
      base: snapshot("cursor-one-opaque-token", undefined, "workspace-exact", "project-exact"),
      actorId: "actor-exact",
      signal: controller.signal,
      fetcher
    });
    controller.abort();
    await expect(pending).resolves.toEqual({ status: "cancelled" });
    expect(String(fetcher.mock.calls[0]?.[0])).toContain("workspaceId=workspace-exact");
    expect(String(fetcher.mock.calls[0]?.[0])).toContain("projectId=project-exact");
    expect(String(fetcher.mock.calls[0]?.[0])).toContain("actorId=actor-exact");

    const lateController = new AbortController();
    let resolveLate!: (value: Response) => void;
    const lateFetcher = vi.fn(() => new Promise<Response>((resolve) => { resolveLate = resolve; }));
    const late = completeGraphVersionHeads({
      base: snapshot("cursor-one-opaque-token"), signal: lateController.signal, fetcher: lateFetcher
    });
    lateController.abort();
    resolveLate(response(page({ [`document:${U(2)}`]: U(102) })));
    await expect(late).resolves.toEqual({ status: "cancelled" });
  });
});
