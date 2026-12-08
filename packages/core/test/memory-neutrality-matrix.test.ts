import { describe, expect, it, vi } from "vitest";

import { buildHostContextBundle, type HostContextEnvironment, type HostContextInput } from "../src/context/host-context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { mergeMem0SearchHits, resolveMem0Connection } from "../src/mem0.js";
import { retrieveForContextWithMem0LiveSearch } from "../src/mem0-live-search.js";
import type { ContextBundle, HubDataset, MemoryMode, Mem0ProviderRequest, Mem0SearchHit } from "../src/index.js";

// ctx-audit-v1 P2b — the memory-provider neutrality matrix (ADR adr-memory-provider-neutrality-v1 §5).
// Every combination of MemoryMode × credential-state × provider-health must produce a SERVED frame
// with the correct typed diagnostic, and no external fetch when the gate says skip. This suite is the
// contract; per repo test discipline weakening it is a violation. It complements (does not duplicate)
// host-context.test.ts and mem0-live-search.test.ts — those pin orchestrator wiring and the single
// happy/degraded legs; this pins the full off-diagonal state grid.

const NOW = new Date("2026-06-10T00:00:00.000Z");
const WS = "ws_demo";
const PROJ = "proj_serai";
const ACTOR = "agent_codex";
// The demo dataset's mem0 connection is scoped to agent_codex → user_avenox in proj_serai.
const ACTOR_OWNER = "user_avenox";
const FAKE_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

const scopedMeta = { workspaceId: WS, projectId: PROJ, actorId: ACTOR };

const baseContextInput = {
  workspaceId: WS,
  projectId: PROJ,
  actorId: ACTOR,
  surface: "codex" as const,
  task: "alpha external memory",
  framePurpose: "boot" as const
};

/** A single mem0 hit scoped to the recalling actor so it survives the post-fetch scope re-narrow. */
const scopedHit = (id: string): Mem0SearchHit => ({
  id,
  memory: `alpha external memory ${id} should surface from mem0`,
  score: 0.99,
  metadata: { ...scopedMeta, namespace: "project.fact", subject: `alpha ${id}` }
});

/** Freshly demo-seeded dataset + its resolved mem0 connection (credentialRef present). */
function seed() {
  const dataset = createDemoDataset();
  const connection = resolveMem0Connection(dataset, WS, PROJ, ACTOR);
  return { dataset, connection };
}

// ---------------------------------------------------------------------------
// MATRIX A — mode × credential-state through retrieveForContextWithMem0LiveSearch
// ---------------------------------------------------------------------------

interface MatrixARow {
  label: string;
  memoryMode: MemoryMode;
  connection: "present" | "absent";
  credentialAvailable: boolean;
  actor: "present" | "absent";
  expectStatus: "executed" | "skipped";
  expectReason?: string;
  fetchCalled: boolean;
  expectMerged?: number;
}

const matrixARows: MatrixARow[] = [
  // mem0 mode across the credential-state grid
  { label: "mem0 + credential + connection → executed", memoryMode: "mem0", connection: "present", credentialAvailable: true, actor: "present", expectStatus: "executed", fetchCalled: true, expectMerged: 1 },
  { label: "mem0 + connection without credential → skipped(missing-credential)", memoryMode: "mem0", connection: "present", credentialAvailable: false, actor: "present", expectStatus: "skipped", expectReason: "missing-credential", fetchCalled: false },
  { label: "mem0 + no connection → skipped(missing-connection)", memoryMode: "mem0", connection: "absent", credentialAvailable: true, actor: "present", expectStatus: "skipped", expectReason: "missing-connection", fetchCalled: false },
  { label: "mem0 + no actor → skipped(missing-actor)", memoryMode: "mem0", connection: "present", credentialAvailable: true, actor: "absent", expectStatus: "skipped", expectReason: "missing-actor", fetchCalled: false },
  // hybrid mode behaves identically to mem0 for the live-search leg (memoryModeUsesMem0 is true)
  { label: "hybrid + credential + connection → executed", memoryMode: "hybrid", connection: "present", credentialAvailable: true, actor: "present", expectStatus: "executed", fetchCalled: true, expectMerged: 1 },
  { label: "hybrid + connection without credential → skipped(missing-credential)", memoryMode: "hybrid", connection: "present", credentialAvailable: false, actor: "present", expectStatus: "skipped", expectReason: "missing-credential", fetchCalled: false },
  { label: "hybrid + no connection → skipped(missing-connection)", memoryMode: "hybrid", connection: "absent", credentialAvailable: true, actor: "present", expectStatus: "skipped", expectReason: "missing-connection", fetchCalled: false },
  { label: "hybrid + no actor → skipped(missing-actor)", memoryMode: "hybrid", connection: "present", credentialAvailable: true, actor: "absent", expectStatus: "skipped", expectReason: "missing-actor", fetchCalled: false },
  // wiki mode short-circuits before every other gate even when fully credentialed
  { label: "wiki + fully credentialed → skipped(memory-mode-wiki)", memoryMode: "wiki", connection: "present", credentialAvailable: true, actor: "present", expectStatus: "skipped", expectReason: "memory-mode-wiki", fetchCalled: false }
];

describe("MATRIX A — mode × credential-state (retrieveForContextWithMem0LiveSearch)", () => {
  it.each(matrixARows)("$label", async (row) => {
    const { dataset, connection } = seed();
    const fetchHits = vi.fn(async () => [scopedHit("alpha")]);

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: row.actor === "present" ? baseContextInput : { ...baseContextInput, actorId: undefined },
      connection: row.connection === "present" ? connection : undefined,
      credentialAvailable: row.credentialAvailable,
      memoryMode: row.memoryMode,
      fetchHits,
      now: NOW
    });

    // Invariant 1: provider absence is a STATE not an error — a RetrievalResult is always served.
    expect(result).toBeDefined();
    expect(Array.isArray(result.items)).toBe(true);
    expect(result.receipt).toBeDefined();

    // Invariant 2: the frame's receipt metadata mirrors the summary diagnostic exactly.
    expect(result.receipt.metadata?.externalMemory).toEqual(result.summary.externalMemory);

    // The fetch boundary is only crossed on the executed diagonal.
    expect(fetchHits).toHaveBeenCalledTimes(row.fetchCalled ? 1 : 0);

    const diag = result.summary.externalMemory as { status: string; reason?: string; merged?: number };
    expect(diag.status).toBe(row.expectStatus);
    if (row.expectReason !== undefined) expect(diag.reason).toBe(row.expectReason);
    if (row.expectStatus === "executed") {
      expect(diag.merged).toBe(row.expectMerged);
      // The merged hit actually reaches the ranked frame.
      expect(result.items.some((item) => item.sourceId === "retr_mem0_alpha")).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// MATRIX B — provider failure shapes (credentialed, mode mem0)
// ---------------------------------------------------------------------------

describe("MATRIX B — provider failure shapes (credentialed, mem0)", () => {
  async function runWithFetch(fetchHits: (request: Mem0ProviderRequest) => Promise<Mem0SearchHit[]>) {
    const { dataset, connection } = seed();
    return retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: baseContextInput,
      connection,
      credentialAvailable: true,
      memoryMode: "mem0",
      fetchHits: vi.fn(fetchHits),
      now: NOW
    });
  }

  it("plain Error → degraded with a TYPED reason (never the provider message), frame still served from the local arm", async () => {
    const result = await runWithFetch(async () => {
      throw new Error("provider offline mid-session");
    });
    // SP-04 flipped this contract: an unclassified provider failure is reported as the typed
    // reason "provider-error". Reflecting the provider's own message was the leak this closes.
    expect(result.summary.externalMemory).toMatchObject({ status: "degraded", reason: "provider-error" });
    expect(JSON.stringify(result.summary.externalMemory)).not.toContain("provider offline mid-session");
    // Local arm still served: no mem0-sourced items, but the frame is a real RetrievalResult.
    expect(result.items.some((item) => String(item.sourceId).startsWith("retr_mem0_"))).toBe(false);
    expect(result.receipt.metadata?.externalMemory).toEqual(result.summary.externalMemory);
  });

  it("a long error message contributes NO provider text to the reason at all (stronger than the old 160-char bound)", async () => {
    const longMessage = "x".repeat(300);
    const result = await runWithFetch(async () => {
      throw new Error(longMessage);
    });
    const diag = result.summary.externalMemory as { status: string; reason: string };
    expect(diag.status).toBe("degraded");
    // Was: truncated to 160 chars of provider text. SP-04: zero chars of provider text, and the
    // reason is bounded by construction because it is drawn from a closed classification set.
    expect(diag.reason).toBe("provider-error");
    expect(diag.reason).not.toContain("x");
    expect(JSON.stringify(result.summary.externalMemory)).not.toContain("xx");
  });

  it("AbortError → degraded(timeout) — the bounded-deadline abort shape", async () => {
    const result = await runWithFetch(async () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    });
    expect(result.summary.externalMemory).toMatchObject({ status: "degraded", reason: "timeout" });
  });

  it("empty result set → executed with received 0, merged 0", async () => {
    const result = await runWithFetch(async () => []);
    expect(result.summary.externalMemory).toMatchObject({ status: "executed", received: 0, merged: 0 });
    expect(result.items.some((item) => String(item.sourceId).startsWith("retr_mem0_"))).toBe(false);
  });

  it("malformed hits (missing id) → merged 0, no throw", async () => {
    const result = await runWithFetch(async () => [{ memory: "malformed hit with no id" } as unknown as Mem0SearchHit]);
    expect(result.summary.externalMemory).toMatchObject({ status: "executed", received: 1, merged: 0 });
    expect(result.items.some((item) => String(item.sourceId).startsWith("retr_mem0_"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// MATRIX C — purposes (live search runs only for the live-search set)
// ---------------------------------------------------------------------------

describe("MATRIX C — framePurpose gate", () => {
  const executesPurposes = ["boot", "reanchor"] as const;
  const skipsPurposes = ["gate", "delegate", "liveness", undefined] as const;

  it.each(executesPurposes)("%s → live search executes and crosses the fetch boundary once", async (purpose) => {
    const { dataset, connection } = seed();
    const fetchHits = vi.fn(async () => [scopedHit("alpha")]);

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: { ...baseContextInput, framePurpose: purpose },
      connection,
      credentialAvailable: true,
      memoryMode: "mem0",
      fetchHits,
      now: NOW
    });

    expect(fetchHits).toHaveBeenCalledTimes(1);
    expect(result.summary.externalMemory).toMatchObject({ status: "executed", merged: 1 });
  });

  it.each(skipsPurposes.map((purpose) => [purpose ?? "(undefined)", purpose] as const))(
    "%s → skipped(non-boot-purpose), fetch never called",
    async (_label, purpose) => {
      const { dataset, connection } = seed();
      const fetchHits = vi.fn(async () => [scopedHit("alpha")]);

      const result = await retrieveForContextWithMem0LiveSearch({
        dataset,
        contextInput: { ...baseContextInput, framePurpose: purpose as never },
        connection,
        credentialAvailable: true,
        memoryMode: "mem0",
        fetchHits,
        now: NOW
      });

      expect(fetchHits).not.toHaveBeenCalled();
      expect(result.summary.externalMemory).toMatchObject({ status: "skipped", reason: "non-boot-purpose" });
      expect(result.receipt.metadata?.externalMemory).toEqual(result.summary.externalMemory);
    }
  );
});

// ---------------------------------------------------------------------------
// MATRIX D — through buildHostContextBundle with a fake host (orchestrator level)
// ---------------------------------------------------------------------------

const SENTINEL_FALLBACK = { sentinel: "fallback" } as unknown as ContextBundle;

const hostInput: HostContextInput = {
  workspaceId: WS,
  projectId: PROJ,
  actorId: ACTOR,
  surface: "codex",
  task: "assemble the boot frame",
  framePurpose: "boot",
  externalMemory: true
};

function makeHost(overrides: Partial<HostContextEnvironment> = {}): HostContextEnvironment {
  const dataset: HubDataset = createDemoDataset();
  return {
    snapshot: () => dataset,
    fallback: () => SENTINEL_FALLBACK,
    fetchHits: async () => [],
    env: {},
    ...overrides
  };
}

describe("MATRIX D — buildHostContextBundle assembles a frame under every provider condition", () => {
  it("a throwing provider still assembles the bundle and carries the degraded diagnostic", async () => {
    const fetchHits = vi.fn(async () => {
      throw new Error("provider down");
    });
    const host = makeHost({ fetchHits, resolveCredential: () => "KEY" });

    const bundle = await buildHostContextBundle(host, hostInput);

    expect(bundle).not.toBe(SENTINEL_FALLBACK);
    expect(bundle.retrieval.externalMemory).toMatchObject({ status: "degraded", reason: "provider-error" });
    expect(JSON.stringify(bundle.retrieval.externalMemory)).not.toContain("provider down");
    expect(fetchHits).toHaveBeenCalledTimes(1);
  });

  it("wiki memory mode assembles the bundle with the skipped(memory-mode-wiki) diagnostic and never fetches", async () => {
    const fetchHits = vi.fn(async () => [scopedHit("alpha")]);
    const host = makeHost({ fetchHits, resolveCredential: () => "KEY" });

    const bundle = await buildHostContextBundle(host, { ...hostInput, memoryMode: "wiki" });

    expect(bundle).not.toBe(SENTINEL_FALLBACK);
    expect(bundle.retrieval.externalMemory).toMatchObject({ status: "skipped", reason: "memory-mode-wiki" });
    expect(fetchHits).not.toHaveBeenCalled();
  });

  it("externalMemory:false routes straight to the surface fallback (no fetch)", async () => {
    const fetchHits = vi.fn(async () => [scopedHit("alpha")]);
    const fallback = vi.fn(() => SENTINEL_FALLBACK);
    const host = makeHost({ fetchHits, fallback, resolveCredential: () => "KEY" });

    const result = await buildHostContextBundle(host, { ...hostInput, externalMemory: false });

    expect(result).toBe(SENTINEL_FALLBACK);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fetchHits).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// MATRIX E — merge invariants (mergeMem0SearchHits directly)
// ---------------------------------------------------------------------------

describe("MATRIX E — mergeMem0SearchHits provider-neutral gates", () => {
  it("marks each merged hit seat-private to the recalling actor's seat owner", async () => {
    const { dataset } = seed();
    const added = mergeMem0SearchHits(dataset, {
      workspaceId: WS,
      projectId: PROJ,
      actorId: ACTOR,
      hits: [scopedHit("alpha")],
      now: NOW.toISOString()
    });

    expect(added).toHaveLength(1);
    const marking = dataset.resourceMarkings.find(
      (item) => item.resourceKind === "memory" && item.resourceId === "retr_mem0_alpha"
    );
    expect(marking).toBeDefined();
    expect(marking?.audience).toBe("seat-private");
    // Bound to the recalling actor's owner so one actor's recall never widens to the workspace.
    expect(marking?.seatOwnerId).toBe(ACTOR_OWNER);
  });

  it("does not double-merge a duplicate (namespace, subject, content) hit within a batch", async () => {
    const { dataset } = seed();
    const shared = { ...scopedMeta, namespace: "project.fact", subject: "dedup-subject" };
    const hits: Mem0SearchHit[] = [
      { id: "dup1", memory: "the same durable fact recalled twice", score: 0.9, metadata: shared },
      { id: "dup2", memory: "the same durable fact recalled twice", score: 0.8, metadata: shared }
    ];

    const added = mergeMem0SearchHits(dataset, {
      workspaceId: WS,
      projectId: PROJ,
      actorId: ACTOR,
      hits,
      now: NOW.toISOString()
    });

    // The second hit collides on (namespace, subject, content) and is dropped.
    expect(added).toHaveLength(1);
    expect(added[0]!.id).toBe("retr_mem0_dup1");
    expect(dataset.memories.filter((memory) => memory.subject === "dedup-subject")).toHaveLength(1);
  });

  it("skips (does not throw on) a hit whose content fails the safe-content guard", async () => {
    const { dataset } = seed();
    let added: ReturnType<typeof mergeMem0SearchHits> | undefined;

    expect(() => {
      added = mergeMem0SearchHits(dataset, {
        workspaceId: WS,
        projectId: PROJ,
        actorId: ACTOR,
        hits: [
          { id: "leak", memory: `never surface ${FAKE_SECRET}`, score: 1, metadata: { ...scopedMeta, namespace: "project.fact", subject: "leak" } },
          scopedHit("clean")
        ],
        now: NOW.toISOString()
      });
    }).not.toThrow();

    expect(added).toBeDefined();
    // Only the clean hit merges; the secret-shaped one is dropped, not thrown.
    expect(added!.map((record) => record.id)).toEqual(["retr_mem0_clean"]);
    expect(JSON.stringify(dataset.memories)).not.toContain("sk-FAKE_TEST_TOKEN");
  });
});
