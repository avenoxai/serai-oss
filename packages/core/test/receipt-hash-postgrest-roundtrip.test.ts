// JEVSYNC-BUG1: a receipt's hash must still validate after a Supabase round trip.
//
// hashReceipt() is sha256 over the whole receipt minus receiptHash, so the exact BYTES of
// startedAt/completedAt are part of the hash. Writers produce JS `toISOString()`
// (`…T21:33:43.666Z`); PostgREST returns the same `timestamptz` instant as
// `…T21:33:43.666+00:00`, with trailing fractional zeros trimmed. Same instant, different bytes,
// so every post-hydration recomputation failed on the production backend — which is why
// applyToolCatalogReconcile refused its own attempt receipt ("has invalid recovery metadata").
//
// In-memory stores cannot see this: nothing reformats a timestamp there. These tests therefore run
// against a Supabase client double and a dataset hydrator that reproduce PostgREST's rendering.
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  createReceiptLinkedSkillApplicationCheckpoint,
  createSkillCandidate,
  createSkillLoadAttributionEvent,
  invokeToolThroughHub,
  serializeLocalMcpStdioAllowlist
} from "../src/index.js";
import { canonicalReceiptTimestamp, createReceipt, hashReceipt, sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { mapReceiptRow, persistReceipt } from "../src/supabase/repositories/receipts.js";
import {
  applyToolCatalogReconcile,
  buildCanonicalNativeToolCatalog,
  planToolCatalogReconcile,
  type ToolCatalogReconcileStore
} from "../src/tool-catalog-reconcile.js";
import type { HubDataset, ResourceVersionRecord, SkillCandidate, ToolCallReceipt } from "../src/types.js";
import {
  postgrestHydratedDataset,
  postgrestHydratedResourceVersions,
  postgrestTimestamptz
} from "./helpers/postgrest-timestamptz.js";
import {
  FakeAtomicReceiptClient,
  LEDGER_ACTOR_ID,
  LEDGER_PROJECT_ID,
  LEDGER_SESSION_ID,
  LEDGER_WORKSPACE_ID,
  makeAtomicLedgerContext,
  makeAtomicLedgerState
} from "./helpers/receipt-ledger-client.js";

const RECONCILE_RECEIPT_NAME = "hub.reconcile_tool_catalog";

function unsignedOf(receipt: ToolCallReceipt): Omit<ToolCallReceipt, "receiptHash"> {
  const { receiptHash: _hash, ...unsigned } = receipt;
  return unsigned;
}

describe("postgrestTimestamptz", () => {
  it.each([
    ["a millisecond fraction keeps three digits", "2026-09-20T21:33:43.666Z", "2026-09-20T21:33:43.666+00:00"],
    ["a zero fraction is dropped entirely", "2026-09-20T21:33:43.000Z", "2026-09-20T21:33:43+00:00"],
    ["a trailing zero is trimmed", "2026-09-20T21:33:43.120Z", "2026-09-20T21:33:43.12+00:00"],
    ["a non-UTC offset is normalised to +00:00", "2026-09-20T23:33:43.666+02:00", "2026-09-20T21:33:43.666+00:00"],
    ["microseconds truncate to the stored millisecond", "2026-09-20T21:33:43.666789+00:00", "2026-09-20T21:33:43.666+00:00"]
  ])("renders %s", (_label, input, expected) => {
    expect(postgrestTimestamptz(input)).toBe(expected);
  });

  it("preserves the instant it renders", () => {
    for (const input of ["2026-09-20T21:33:43.666Z", "2026-09-20T21:33:43.000Z", "2026-09-20T21:33:43.120Z"]) {
      expect(Date.parse(postgrestTimestamptz(input))).toBe(Date.parse(input));
    }
  });

  it("never invents an instant for unparseable input", () => {
    expect(() => postgrestTimestamptz("not-a-timestamp"))
      .toThrow(/postgrestTimestamptz requires a parseable instant/);
  });
});

describe("tool_call_receipts hash across a PostgREST round trip", () => {
  afterAll(() => vi.useRealTimers());

  async function recordThroughPostgrest(input: {
    startedAt: string;
    completedAt?: string;
    overrides?: Partial<ToolCallReceipt>;
  }) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(input.startedAt));
    try {
      const state = makeAtomicLedgerState();
      const client = new FakeAtomicReceiptClient(state, "atomic", { postgrestTimestamps: true });
      const receipt: ToolCallReceipt = {
        ...createReceipt({
          workspaceId: LEDGER_WORKSPACE_ID,
          projectId: LEDGER_PROJECT_ID,
          actorId: LEDGER_ACTOR_ID,
          sessionId: LEDGER_SESSION_ID,
          toolName: "hub_receipt_roundtrip_probe",
          riskLevel: "write",
          status: "executed",
          input: { nested: { ok: true }, count: 2 },
          outputHash: "roundtrip-output-hash",
          metadata: { source: "postgrest-roundtrip-test" },
          ...(input.completedAt === undefined ? {} : { completedAt: input.completedAt })
        }),
        ...input.overrides
      };
      await persistReceipt(makeAtomicLedgerContext(client), receipt);
      const row = state.rows[0];
      if (!row) throw new Error("expected the receipt row to land in the double");
      return { receipt, row, state };
    } finally {
      vi.useRealTimers();
    }
  }

  it.each([
    ["a millisecond fraction", "2026-09-20T21:33:43.666Z", undefined],
    ["a zero fraction PostgREST drops", "2026-09-20T21:33:43.000Z", undefined],
    ["a trailing zero PostgREST trims", "2026-09-20T21:33:43.120Z", undefined],
    ["a completedAt alongside startedAt", "2026-09-20T21:33:43.666Z", "2026-09-20T21:33:44.000Z"]
  ] as const)("verifies a receipt recorded with %s", async (_label, startedAt, completedAt) => {
    const { receipt, row } = await recordThroughPostgrest({ startedAt, completedAt });

    // The double must actually have reformatted, or this test proves nothing.
    expect(row.started_at).toBe(postgrestTimestamptz(startedAt));
    expect(row.started_at).not.toBe(startedAt);

    // Hydration emits the canonical spelling the hash was taken over.
    expect(receipt.startedAt).toBe(startedAt);
    expect(receipt.completedAt).toBe(completedAt);
    expect(hashReceipt(unsignedOf(receipt))).toBe(receipt.receiptHash);

    // A fresh read of the same durable row hydrates to the same verifiable receipt.
    const rehydrated = mapReceiptRow(row);
    expect(hashReceipt(unsignedOf(rehydrated))).toBe(rehydrated.receiptHash);
    expect(rehydrated.startedAt).toBe(startedAt);
  });

  it("canonicalises a caller-supplied non-canonical startedAt before hashing and storing it", async () => {
    const { receipt, row } = await recordThroughPostgrest({
      startedAt: "2026-09-20T21:33:43.666Z",
      overrides: {
        // An offset spelling of the same instant, plus a fraction-less completedAt: exactly what a
        // caller that read a timestamp back out of Postgres hands to the store.
        startedAt: "2026-09-20T23:33:43.666+02:00",
        completedAt: "2026-09-20T21:34:00+00:00"
      }
    });

    expect(receipt.startedAt).toBe("2026-09-20T21:33:43.666Z");
    expect(receipt.completedAt).toBe("2026-09-20T21:34:00.000Z");
    expect(hashReceipt(unsignedOf(receipt))).toBe(receipt.receiptHash);
    // The durable row still holds the instant the caller meant, not a rewritten one.
    expect(Date.parse(String(row.started_at))).toBe(Date.parse("2026-09-20T21:33:43.666Z"));
    expect(Date.parse(String(row.completed_at))).toBe(Date.parse("2026-09-20T21:34:00.000Z"));
  });

  // NIT-8: persistReceipt rewrites the object it is handed. That is declared in its JSDoc and
  // pinned here, because it is load-bearing rather than incidental: appendReceipt pushes the SAME
  // object into ctx.dataset.receipts, so a copy would leave the dataset entry holding a receipt
  // that never received its durable id, sequence or server-signed hash.
  it("canonicalises the caller's receipt in place, keeping the dataset entry and the handle one object", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-20T21:33:43.666Z"));
    try {
      const client = new FakeAtomicReceiptClient(makeAtomicLedgerState(), "atomic", { postgrestTimestamps: true });
      const ctx = makeAtomicLedgerContext(client);
      const receipt: ToolCallReceipt = {
        ...createReceipt({
          workspaceId: LEDGER_WORKSPACE_ID,
          projectId: LEDGER_PROJECT_ID,
          actorId: LEDGER_ACTOR_ID,
          sessionId: LEDGER_SESSION_ID,
          toolName: "hub_receipt_inplace_probe",
          riskLevel: "write",
          status: "executed",
          input: { probe: true },
          // Supplied deliberately: a receipt minted with NO metadata hydrates back with `{}`, which
          // the RPC never signed, so its hash cannot verify. That asymmetry is unrelated to
          // timestamps and predates this change — see the round-2 report follow-up.
          metadata: { source: "inplace-probe" }
        }),
        startedAt: "2026-09-20T23:33:43.666+02:00"
      };
      ctx.dataset.receipts.push(receipt);

      await persistReceipt(ctx, receipt);

      expect(ctx.dataset.receipts.at(-1)).toBe(receipt);
      expect(receipt.startedAt).toBe("2026-09-20T21:33:43.666Z");
      expect(receipt.sequence).toBe(1);
      expect(hashReceipt(unsignedOf(receipt))).toBe(receipt.receiptHash);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still refuses a receipt whose hashed payload was really tampered with", async () => {
    const { receipt } = await recordThroughPostgrest({ startedAt: "2026-09-20T21:33:43.666Z" });
    expect(hashReceipt(unsignedOf(receipt))).toBe(receipt.receiptHash);

    const tamperedPayload: ToolCallReceipt = { ...receipt, outputHash: "tampered-output-hash" };
    expect(hashReceipt(unsignedOf(tamperedPayload))).not.toBe(tamperedPayload.receiptHash);

    // A different INSTANT is a real change, not a spelling: canonicalisation must not hide it.
    const tamperedInstant: ToolCallReceipt = { ...receipt, startedAt: "2026-09-20T21:33:43.667Z" };
    expect(hashReceipt(unsignedOf(tamperedInstant))).not.toBe(tamperedInstant.receiptHash);
  });
});

describe("tool catalog reconcile recovery across a PostgREST round trip", () => {
  const scope = { workspaceId: "ws_catalog_reconcile", projectId: "proj_catalog_reconcile" };
  const actorId = "agent_catalog_reconcile";
  const missingNames = ["hub.evaluate_skill_forge", "hub.reconcile_delegation"];

  /**
   * Commit the catalog CAS, flush the attempt receipt durably, then fail the resource-version
   * flush — the durable state a restart actually finds when reconcile is interrupted.
   */
  function storeWithVersionFlushFailure(backing: InMemoryHubStore, durableVersionCount = 0) {
    let flushCount = 0;
    let durable = structuredClone(backing.snapshot());
    const versionBaseline = durable.resourceVersions.length;
    const receiptBaseline = durable.receipts.length;
    return {
      versionBaseline,
      receiptBaseline,
      durableSnapshot: () => durable,
      store: {
        snapshot: () => backing.snapshot(),
        appendReceipt: (receipt) => backing.appendReceipt(receipt),
        appendResourceVersion: (version) => backing.appendResourceVersion(version),
        appendTool: (tool) => backing.appendTool(tool),
        flush: async () => {
          flushCount += 1;
          if (flushCount === 2) {
            const pending = structuredClone(backing.snapshot());
            // How many of the freshly appended recovery versions reached durable storage before
            // the flush died. 0 leaves the resume with nothing to compare; keeping them is what
            // drives the byte-for-byte version-equality branch on the next attempt.
            pending.resourceVersions = pending.resourceVersions.slice(0, versionBaseline + durableVersionCount);
            pending.receipts = pending.receipts.slice(0, receiptBaseline + 1);
            durable = pending;
            throw new Error("durable CAS version flush failed");
          }
          durable = structuredClone(backing.snapshot());
        },
        compareAndApplyToolCatalogReconcile: async ({ changes }) => {
          const committed = changes.map((change) => backing.appendTool(change.after));
          durable = structuredClone(backing.snapshot());
          return committed;
        }
      } satisfies ToolCatalogReconcileStore
    };
  }

  /** Interrupted reconcile: attempt receipt durable, no final receipt, `durableVersionCount` versions. */
  async function interruptedReconcile(durableVersionCount = 0): Promise<HubDataset> {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const backing = new InMemoryHubStore({
      ...createDemoDataset(),
      tools: canonical.filter((tool) => !missingNames.includes(tool.name))
    });
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
    const fault = storeWithVersionFlushFailure(backing, durableVersionCount);
    await expect(applyToolCatalogReconcile(fault.store, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    })).rejects.toThrow(/durable CAS version flush failed/);
    const committed = structuredClone(fault.durableSnapshot());
    expect(committed.receipts.slice(fault.receiptBaseline).map((receipt) => receipt.status))
      .toEqual(["planned"]);
    return committed;
  }

  function restartedStore(dataset: HubDataset) {
    const backing = new InMemoryHubStore(dataset);
    return {
      backing,
      store: {
        snapshot: () => backing.snapshot(),
        appendReceipt: (receipt) => backing.appendReceipt(receipt),
        appendResourceVersion: (version) => backing.appendResourceVersion(version),
        appendTool: (tool) => backing.appendTool(tool),
        flush: async () => undefined,
        compareAndApplyToolCatalogReconcile: async () => {
          throw new Error("recovery must not replay the committed CAS");
        }
      } satisfies ToolCatalogReconcileStore
    };
  }

  function findAttempt(dataset: HubDataset): ToolCallReceipt {
    const attempt = dataset.receipts.find((receipt) =>
      receipt.toolName === RECONCILE_RECEIPT_NAME && receipt.status === "planned"
    );
    if (!attempt) throw new Error("missing durable recovery attempt receipt");
    return attempt;
  }

  async function resume(dataset: HubDataset) {
    const restarted = restartedStore(dataset);
    const postCommitPlan = planToolCatalogReconcile({ ...scope, dataset: restarted.backing.snapshot() });
    expect(postCommitPlan.hasDrift).toBe(false);
    return {
      restarted,
      run: () => applyToolCatalogReconcile(restarted.store, {
        ...scope,
        actorId,
        expectedPlanHash: postCommitPlan.planHash,
        plan: postCommitPlan
      })
    };
  }

  it("accepts its own attempt receipt after the durable rows are hydrated back", async () => {
    const committed = await interruptedReconcile();
    const hydrated = postgrestHydratedDataset(committed);

    // The hydrator must actually have changed the bytes, or this test proves nothing.
    expect(findAttempt(hydrated).startedAt).not.toBe(findAttempt(committed).startedAt);
    expect(Date.parse(findAttempt(hydrated).startedAt))
      .toBe(Date.parse(findAttempt(committed).startedAt));

    const { run } = await resume(hydrated);
    const recovered = await run();

    expect(recovered).toMatchObject({
      status: "executed",
      attemptReceipt: { status: "planned" },
      receipt: { status: "executed" }
    });
    expect(recovered.applied.map((change) => change.name).sort()).toEqual([...missingNames].sort());
  });

  it.each([
    [
      "a tampered hashed payload",
      (attempt: ToolCallReceipt) => {
        attempt.inputHash = sha256({ tampered: "recovery payload" });
      }
    ],
    [
      "a rewritten instant rather than a rewritten spelling",
      (attempt: ToolCallReceipt) => {
        attempt.startedAt = new Date(Date.parse(attempt.startedAt) + 1_000).toISOString();
      }
    ]
  ] as const)("still rejects %s on a hydrated attempt receipt", async (_label, tamper) => {
    const hydrated = postgrestHydratedDataset(await interruptedReconcile());
    tamper(findAttempt(hydrated));

    const { run } = await resume(hydrated);
    await expect(run()).rejects.toThrow(/invalid recovery metadata/);
  });

  /**
   * The other half of the production blocker (review MAJOR-1). The receipt-hash fix alone does not
   * unblock reconcile: when the interrupted run DID get its resource versions durable, the resume
   * re-reads them through `mapVersionRow` and compares the whole record byte-for-byte (`stableJson`,
   * `tool-catalog-reconcile.ts` `existingRecoveryResourceVersion`) against an `expected` whose
   * `createdAt` is the `versionCreatedAt` captured in receipt JSONB — canonical ISO-Z, because
   * PostgREST never reformats jsonb. Versions hydrated as `…+00:00` therefore threw "conflicts with
   * recovery evidence". These tests run the versions through the REAL mapper, so they fail if
   * `mapVersionRow` stops canonicalising.
   */
  async function interruptedReconcileWithDurableVersions() {
    const committed = await interruptedReconcile(2);
    const attemptId = findAttempt(committed).id;
    const recoveryVersionIds = committed.resourceVersions
      .filter((version) => version.sourceReceiptIds.includes(attemptId))
      .map((version) => version.id);
    // Vacuity guards: the equality branch only runs if this reconcile's own versions really are
    // durable, and the double only proves something if PostgREST's rendering really differs.
    expect(recoveryVersionIds).toHaveLength(2);
    expect(committed.resourceVersions
      .filter((version) => recoveryVersionIds.includes(version.id))
      .every((version) => postgrestTimestamptz(version.createdAt) !== version.createdAt)).toBe(true);

    const hydrated = postgrestHydratedDataset(committed);
    hydrated.resourceVersions = postgrestHydratedResourceVersions(committed.resourceVersions);
    return { committed, hydrated, recoveryVersionIds, durableVersionCount: committed.resourceVersions.length };
  }

  it("accepts durable recovery resource versions hydrated back through mapVersionRow", async () => {
    const { hydrated, durableVersionCount } = await interruptedReconcileWithDurableVersions();

    const { restarted, run } = await resume(hydrated);
    const recovered = await run();

    expect(recovered).toMatchObject({ status: "executed", receipt: { status: "executed" } });
    expect(recovered.versions).toHaveLength(2);
    // Adopted, not re-appended: the equality branch is what proves the comparison actually ran.
    expect(restarted.backing.snapshot().resourceVersions).toHaveLength(durableVersionCount);
    expect(recovered.versions.map((version) => version.createdAt)
      .every((createdAt) => canonicalReceiptTimestamp(createdAt) === createdAt)).toBe(true);
  });

  it.each([
    ["a rewritten changeSummary", (version: ResourceVersionRecord) => { version.changeSummary = "Reconcile something else."; }],
    ["a rewritten contentHash", (version: ResourceVersionRecord) => { version.contentHash = sha256({ tampered: "version content" }); }],
    ["a genuinely different createdAt instant", (version: ResourceVersionRecord) => {
      version.createdAt = new Date(Date.parse(version.createdAt) + 1_000).toISOString();
    }]
  ] as const)("still rejects a durable version with %s", async (_label, tamper) => {
    const { hydrated, recoveryVersionIds } = await interruptedReconcileWithDurableVersions();
    const target = hydrated.resourceVersions.find((version) => recoveryVersionIds.includes(version.id));
    if (!target) throw new Error("expected a durable recovery resource version");
    tamper(target);

    const { run } = await resume(hydrated);
    await expect(run()).rejects.toThrow(/conflicts with recovery evidence/);
  });
});

describe("governed work admission across a PostgREST round trip", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  const sessionId = "fixture-postgrest-roundtrip-work";
  let baseline: HubDataset;
  let skill: SkillCandidate;
  let workReceiptId: string;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-20T21:33:43.120Z"));
    const fixture = fileURLToPath(new URL("./fixtures/local-mcp-stdio-fixture.mjs", import.meta.url));
    vi.stubEnv("SERAI_LOCAL_MCP_ENABLED", "1");
    vi.stubEnv(
      "SERAI_LOCAL_MCP_STDIO_ALLOWLIST",
      serializeLocalMcpStdioAllowlist([{ command: process.execPath, args: [fixture] }])
    );
    const dataset = createDemoDataset();
    skill = createSkillCandidate({
      ...scope,
      name: "Round-trip governed work",
      description: "Verify the echoed marker.",
      triggerReason: "Repeated fixture verification",
      draftContent: "# Verify the echoed marker",
      status: "candidate"
    });
    dataset.skills.push(skill);
    dataset.mcpConnections.push({
      id: "mcp-roundtrip-fixture",
      ...scope,
      scope: "project",
      ownerId: dataset.workspaces[0]!.ownerId,
      name: "Round-trip evidence fixture",
      transport: "stdio",
      endpoint: JSON.stringify({ command: process.execPath, args: [fixture] }),
      enabled: true,
      createdAt: "2026-01-01T00:00:00.000Z"
    });
    dataset.tools.push({
      id: "tool-roundtrip-fixture",
      ...scope,
      scope: "project",
      provider: "mcp",
      connectionId: "mcp-roundtrip-fixture",
      name: "fixture.echo",
      providerToolSlug: "fixture.echo",
      namespace: "fixture",
      description: "Echo a marker.",
      riskLevel: "read",
      requiresApproval: false,
      inputSchema: { message: "string" }
    });
    const store = new InMemoryHubStore(dataset);
    store.appendSkillAttributionEvent(createSkillLoadAttributionEvent({
      skill,
      actorId: scope.actorId,
      sessionId,
      sourceKind: "hub_use_skill",
      occurredAt: "2026-01-01T00:00:00.000Z"
    }));
    const result = await invokeToolThroughHub({
      store,
      ...scope,
      sessionId,
      surface: "codex",
      toolName: "fixture.echo",
      toolInput: { message: "verified" },
      enrichment: false
    });
    expect(result.decision).toBe("executed");
    workReceiptId = result.receipt.id;
    baseline = store.snapshot();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function checkpoint(dataset: HubDataset) {
    return createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: scope.actorId,
      sessionId,
      receiptId: workReceiptId
    });
  }

  it("anchors the application to its admission receipt after hydration reformats both receipts", () => {
    // Vacuity guard: the unhydrated fixture is a genuinely valid governed-work pair.
    expect(checkpoint(structuredClone(baseline))).toMatchObject({
      workReceipt: { id: workReceiptId, toolName: "hub_invoke_tool" }
    });

    const hydrated = postgrestHydratedDataset(baseline);
    const hydratedWork = hydrated.receipts.find((receipt) => receipt.id === workReceiptId)!;
    const originalWork = baseline.receipts.find((receipt) => receipt.id === workReceiptId)!;
    expect(hydratedWork.startedAt).not.toBe(originalWork.startedAt);
    expect(Date.parse(hydratedWork.startedAt)).toBe(Date.parse(originalWork.startedAt));

    expect(checkpoint(hydrated)).toMatchObject({
      workReceipt: { id: workReceiptId, toolName: "hub_invoke_tool" }
    });
  });

  it("still refuses a hydrated final receipt whose hashed payload was tampered with", () => {
    const hydrated = postgrestHydratedDataset(baseline);
    const work = hydrated.receipts.find((receipt) => receipt.id === workReceiptId)!;
    work.outputHash = sha256({ tampered: "governed work output" });

    expect(() => checkpoint(hydrated)).toThrow(/not governed work/);
  });
});
