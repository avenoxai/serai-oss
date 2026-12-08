import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApprovalPlan } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createFactRecord, detectFactConflicts, findLiveFactsByEntity } from "../src/facts.js";
import { createReceipt } from "../src/receipt.js";
import { createResourceMarking } from "../src/sharing/audience.js";
import type { MarkResourceAudienceInput } from "../src/sharing/orchestrators.js";
import { executeGovernedTool } from "../src/tool-executors.js";
import { InMemoryHubStore, JsonlHubStore, type HubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { FactRecord, HubDataset, ResourceMarking, ToolCallReceipt } from "../src/types.js";

// The governed hub.record_fact write verb — the agent-facing path that makes the FactRecord
// keystone actually useful. It rides the same orchestrator envelope as hub.record_memory (one
// final receipt + run-events) and the appendFact chokepoint (INV1 confirmed-only, INV2
// transaction-time supersession). Org-truth is a "write": gated by the default write-approval
// policy, so nothing lands without authorization. These exercise the FULL path end-to-end on the
// demo dataset (the real catalog entry from tools-seed), never mocking @serai/core internals.

const base = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_facts"
};

type RecordFactOutput = { accepted: boolean; fact: FactRecord; supersededIds: string[] };

/** Pre-approve a hub.record_fact write (write risk is gated by default) and invoke it. */
async function recordFactApproved(store: HubStore, toolInput: Record<string, unknown>) {
  const plan = createApprovalPlan({
    ...base,
    toolName: "hub.record_fact",
    reason: "record org fact",
    riskLevel: "write",
    input: toolInput
  });
  plan.approval.status = "approved";
  store.appendApproval(plan.approval);
  return invokeToolThroughHub({ store, ...base, toolName: "hub.record_fact", toolInput, approvalId: plan.approval.id });
}

/** The two local backends a real, unmarked evidence receipt must work on. */
interface EvidenceStoreHarness {
  store: HubStore;
  /** A store that re-reads durable state (the same instance for the in-memory backend). */
  reopen: () => HubStore;
  cleanup: () => void;
}

const evidenceStores: Array<[string, () => EvidenceStoreHarness]> = [
  ["in-memory", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    return { store, reopen: () => store, cleanup: () => undefined };
  }],
  ["jsonl", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fact-evidence-"));
    const filePath = join(tempDir, "events.jsonl");
    return {
      store: new JsonlHubStore(createDemoDataset(), filePath),
      reopen: () => new JsonlHubStore(createDemoDataset(), filePath),
      cleanup: () => rmSync(tempDir, { recursive: true, force: true })
    };
  }]
];

describe("hub.record_fact governed write verb", () => {
  it("is registered in the demo native catalog as a write-risk tool", () => {
    const tool = createDemoDataset().tools.find((item) => item.name === "hub.record_fact");
    expect(tool).toBeDefined();
    expect(tool!.provider).toBe("native");
    expect(tool!.riskLevel).toBe("write");
  });

  it("is gated by default: an unauthorized write needs approval and lands no fact", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...base,
      toolName: "hub.record_fact",
      toolInput: { entityType: "deal", entityId: "ungated-1", predicate: "stage", value: "won" }
    });
    expect(result.decision).toBe("needs_approval");
    // the hub wrote nothing — org-truth is never recorded without authorization
    expect(
      findLiveFactsByEntity(store.snapshot(), "deal", "ungated-1", "stage", base.workspaceId, base.projectId)
    ).toHaveLength(0);
  });

  it("executes with approval and lands a confirmed fact", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await recordFactApproved(store, {
      entityType: "deal",
      entityId: "acme-001",
      predicate: "stage",
      value: "won"
    });

    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.riskLevel).toBe("write");

    const output = result.output as RecordFactOutput;
    expect(output.accepted).toBe(true);
    expect(output.fact.provenance).toBe("confirmed");

    const live = findLiveFactsByEntity(store.snapshot(), "deal", "acme-001", "stage", base.workspaceId, base.projectId);
    expect(live).toHaveLength(1);
    expect(live[0]!.value).toBe("won");
    expect(live[0]!.source).toBe("agent");
  });

  // The realistic evidence shape: the executed final receipt of a PRIOR governed call, cited with no
  // seeded marking. appendReceipt never marks a receipt (only explicit operator audience changes
  // do), so the source audience must derive from the receipt's own scope, as memory evidence does.
  it.each(evidenceStores)("%s: grounds a fact in the executed receipt of a prior governed call", async (_label, openStore) => {
    const harness = openStore();
    try {
      const { store } = harness;
      const first = await recordFactApproved(store, {
        entityType: "deal", entityId: "acct-9-renewal", predicate: "stage", value: "won"
      });
      expect(first.decision).toBe("executed");
      expect(first.receipt.status).toBe("executed");
      const receiptId = first.receipt.id;
      expect(store.snapshot().receipts.filter((receipt) => receipt.id === receiptId)).toHaveLength(1);
      expect(store.snapshot().resourceMarkings.filter((marking) =>
        marking.resourceKind === "receipt" && marking.resourceId === receiptId
      )).toEqual([]);

      const result = await recordFactApproved(store, {
        entityType: "account",
        entityId: "acct-9",
        predicate: "tier",
        value: "enterprise",
        sourceReceiptId: receiptId
      });
      expect(result.decision).toBe("executed");
      expect((result.output as RecordFactOutput).fact.sourceReceiptId).toBe(receiptId);

      // Durable, not just process-local: the JSONL case replays the file into a fresh store.
      const live = findLiveFactsByEntity(harness.reopen().snapshot(), "account", "acct-9", "tier", base.workspaceId, base.projectId);
      expect(live).toHaveLength(1);
      expect(live[0]!.sourceReceiptId).toBe(receiptId);
    } finally {
      harness.cleanup();
    }
  });

  it.each(evidenceStores)("%s: a real receipt cannot ground a fact outside its project", async (_label, openStore) => {
    const harness = openStore();
    try {
      const { store } = harness;
      const first = await recordFactApproved(store, {
        entityType: "deal", entityId: "acct-10-renewal", predicate: "stage", value: "won"
      });
      expect(first.receipt.projectId).toBe(base.projectId);
      for (const projectId of ["proj_avenoxos", undefined]) {
        const before = structuredClone(store.snapshot().facts);
        const result = await executeFact(store, {
          ...evidenceFactInput, sourceReceiptId: first.receipt.id
        }, { projectId });
        expect(result.outcome).toBe("rejected");
        expect(result.output).toMatchObject({ code: "fact_source_unavailable" });
        expect(store.snapshot().facts).toEqual(before);
      }
    } finally {
      harness.cleanup();
    }
  });

  it("supersedes a live prior on the same triple (INV2: append-only, latest wins)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = await recordFactApproved(store, {
      entityType: "deal",
      entityId: "acme-777",
      predicate: "stage",
      value: "negotiation"
    });
    const firstFact = (first.output as RecordFactOutput).fact;

    const second = await recordFactApproved(store, {
      entityType: "deal",
      entityId: "acme-777",
      predicate: "stage",
      value: "won"
    });
    expect((second.output as RecordFactOutput).supersededIds).toContain(firstFact.id);

    const live = findLiveFactsByEntity(store.snapshot(), "deal", "acme-777", "stage", base.workspaceId, base.projectId);
    expect(live).toHaveLength(1);
    expect(live[0]!.value).toBe("won");

    // the prior is retired (invalidAt stamped), NOT deleted — append-only truth ledger
    const all = store.snapshot().facts.filter((f) => f.entityId === "acme-777" && f.predicate === "stage");
    expect(all).toHaveLength(2);
    expect(all.find((f) => f.id === firstFact.id)?.invalidAt).toBeTruthy();
  });
});

describe("entityRefs grounding rail (receipt + run-event)", () => {
  it("stamps normalized agent-confirmed entityRefs onto the receipt metadata", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...base,
      toolName: "hub.get_context",
      toolInput: { task: "review the acme deal" },
      entityRefs: [
        { entityType: "deal", entityId: "acme-1" },
        { entityType: "deal", entityId: "acme-1" }, // duplicate → deduped
        { entityType: "  person ", entityId: " taha " }, // trimmed
        { entityType: "", entityId: "dropme" } // empty field → dropped
      ]
    });
    expect(result.decision).toBe("executed");
    expect(result.receipt.metadata?.entityRefs).toEqual([
      { entityType: "deal", entityId: "acme-1" },
      { entityType: "person", entityId: "taha" }
    ]);
  });

  it("omits the entityRefs key entirely when none are supplied (no receipt-hash churn)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...base,
      toolName: "hub.get_context",
      toolInput: { task: "no entities here" }
    });
    expect(result.decision).toBe("executed");
    expect(result.receipt.metadata && "entityRefs" in result.receipt.metadata).toBe(false);
  });

  it("surfaces the receipt's entityRefs on the ToolResult run event", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...base,
      runId: "run_approval_demo", // a seeded demo run so run-events project
      toolName: "hub.get_context",
      toolInput: { task: "review the acme deal" },
      entityRefs: [{ entityType: "deal", entityId: "acme-1" }]
    });
    expect(result.decision).toBe("executed");
    const toolResult = store
      .snapshot()
      .runEvents.find((event) => event.eventType === "ToolResult" && event.receiptId === result.receipt.id);
    expect(toolResult, "a ToolResult run event should be projected").toBeTruthy();
    expect(toolResult!.safePayload.entityRefs).toEqual([{ entityType: "deal", entityId: "acme-1" }]);
  });
});

// Defense-in-depth executor tests use the real native dispatcher/store and no crypto/core mocks.
// They do not certify durable Supabase atomicity or evidence freshness across processes.
// The fixture receipt is UNMARKED, like every receipt a normal flow writes; tests that exercise an
// explicit operator audience change add one THROUGH THE PRODUCTION WRITER (markReceiptAudience ->
// store.markResourceAudience), so a fixture can only hold a marking production can hold. The one
// raw-row helper (pushMalformedMarking) is reserved for labelled defense-in-depth cases.
function factEvidenceFixture() {
  const dataset = createDemoDataset();
  const receipt = createReceipt({
    ...base,
    toolName: "fixture.read_account",
    riskLevel: "read",
    status: "executed",
    input: { account: "fact-evidence-account" }
  });
  dataset.receipts.push(receipt);
  return { dataset, receipt };
}

function markReceiptAudience(
  store: HubStore,
  receiptId: string,
  input: Partial<Omit<MarkResourceAudienceInput, "resourceKind" | "resourceId">> = {}
): ResourceMarking {
  return store.markResourceAudience({
    workspaceId: base.workspaceId,
    projectId: base.projectId,
    audience: "project-shared",
    ...input,
    resourceKind: "receipt",
    resourceId: receiptId
  });
}

/** Defense-in-depth ONLY: a raw row the production writer refuses to create. */
function pushMalformedMarking(
  fixture: ReturnType<typeof factEvidenceFixture>,
  overrides: Partial<ResourceMarking> = {}
): ResourceMarking {
  const marking: ResourceMarking = {
    ...createResourceMarking({
      workspaceId: base.workspaceId,
      projectId: base.projectId,
      resourceKind: "receipt",
      resourceId: fixture.receipt.id,
      audience: "project-shared"
    }),
    ...overrides
  };
  fixture.dataset.resourceMarkings.push(marking);
  return marking;
}

const evidenceFactInput = {
  entityType: "account",
  entityId: "fact-evidence-account",
  predicate: "tier",
  value: "enterprise"
};

/** Scope overrides are SPREAD, so an explicit `projectId: undefined` targets a workspace-global fact. */
async function executeFact(
  store: HubStore,
  toolInput: Record<string, unknown>,
  scope: { actorId?: string; projectId?: string | undefined } = {}
) {
  const dataset = store.snapshot();
  const tool = dataset.tools.find((item) => item.name === "hub.record_fact");
  if (!tool) throw new Error("Missing native fact test fixture.");
  return executeGovernedTool({
    ...base, ...scope, dataset, store, tool, toolInput, executorBackend: "direct"
  });
}

describe("fact evidence preconditions before mutation", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-22T12:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("a write approval cannot turn a nonexistent pointer into evidence or retire prior truth", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const initial = await recordFactApproved(store, { ...evidenceFactInput, value: "standard" });
    expect(initial.decision).toBe("executed");
    const before = structuredClone(store.snapshot().facts);
    const result = await recordFactApproved(store, {
      ...evidenceFactInput, sourceReceiptId: "missing-fact-evidence"
    });
    expect(result.decision).not.toBe("executed");
    expect(result.receipt.status).not.toBe("executed");
    expect(store.snapshot().facts).toEqual(before);
  });

  it.each([
    ["planned", "fact_source_not_eligible"],
    ["blocked", "fact_source_not_eligible"],
    ["failed", "fact_source_not_eligible"]
  ] as const)("%s receipt is a definitive no-effect rejection", async (status, code) => {
    const fixture = factEvidenceFixture();
    fixture.receipt.status = status;
    const store = new InMemoryHubStore(fixture.dataset);
    const before = structuredClone(store.snapshot().facts);
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: fixture.receipt.id });
    expect(result.outcome).toBe("rejected");
    expect(result.output).toMatchObject({ status: "rejected", code });
    expect(store.snapshot().facts).toEqual(before);
  });

  it.each([
    ["workspace", { workspaceId: "foreign-workspace" }],
    ["project", { projectId: "foreign-project" }]
  ] satisfies Array<[string, Partial<ToolCallReceipt>]>)("rejects foreign %s evidence", async (_label, overrides) => {
    const fixture = factEvidenceFixture();
    Object.assign(fixture.receipt, overrides);
    const store = new InMemoryHubStore(fixture.dataset);
    const before = structuredClone(store.snapshot().facts);
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: fixture.receipt.id });
    expect(result.outcome).toBe("rejected");
    expect(result.output).toMatchObject({ code: "fact_source_unavailable" });
    expect(store.snapshot().facts).toEqual(before);
    // Indistinguishable from an id that does not exist at all: no cross-scope existence signal.
    const absent = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: "no-such-receipt" });
    expect(absent.output).toEqual(result.output);
  });

  it("does not reveal an unreadable receipt's status: the read decision runs first (F40-3)", async () => {
    for (const status of ["planned", "blocked", "failed", "executed"] as const) {
      const fixture = factEvidenceFixture();
      fixture.receipt.status = status;
      const store = new InMemoryHubStore(fixture.dataset);
      const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: fixture.receipt.id }, { actorId: "missing-actor" });
      expect(result.outcome).toBe("rejected");
      expect(result.output).toMatchObject({ code: "fact_source_not_readable" });
    }
  });

  it.each([
    ["project", base.projectId],
    ["workspace-global", undefined]
  ] as const)("an unmarked %s receipt takes its audience from its own scope and grounds a project fact", async (_label, receiptProjectId) => {
    const fixture = factEvidenceFixture();
    fixture.receipt.projectId = receiptProjectId;
    const store = new InMemoryHubStore(fixture.dataset);
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: fixture.receipt.id });
    expect(result.outcome).toBe("executed");
    expect((result.output as RecordFactOutput).fact).toMatchObject({
      sourceReceiptId: fixture.receipt.id, projectId: base.projectId, scope: "project"
    });
    // Derivation is read-side only: it never writes a marking for the cited receipt.
    expect(store.snapshot().resourceMarkings.filter((marking) => marking.resourceId === fixture.receipt.id)).toEqual([]);
  });

  it("an unmarked workspace-global receipt grounds a workspace-global fact", async () => {
    const fixture = factEvidenceFixture();
    fixture.receipt.projectId = undefined;
    const store = new InMemoryHubStore(fixture.dataset);
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: fixture.receipt.id }, { projectId: undefined });
    expect(result.outcome).toBe("executed");
    expect((result.output as RecordFactOutput).fact).toMatchObject({ sourceReceiptId: fixture.receipt.id, scope: "global" });
    expect((result.output as RecordFactOutput).fact.projectId).toBeUndefined();
  });

  it.each([
    ["foreign-project", (store: HubStore, receiptId: string) => {
      markReceiptAudience(store, receiptId, { projectId: "proj_avenoxos" });
    }],
    ["foreign-workspace", (store: HubStore, receiptId: string) => {
      markReceiptAudience(store, receiptId, { workspaceId: "foreign-workspace", projectId: undefined, audience: "workspace-shared" });
    }]
  ] as const)("a %s explicit marking fails closed instead of falling back to the scope audience", async (_label, mark) => {
    const fixture = factEvidenceFixture();
    const store = new InMemoryHubStore(fixture.dataset);
    mark(store, fixture.receipt.id);
    const before = structuredClone(store.snapshot().facts);
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: fixture.receipt.id });
    expect(result.outcome).toBe("rejected");
    expect(result.output).toMatchObject({ code: "fact_source_audience_unknown" });
    expect(store.snapshot().facts).toEqual(before);
  });

  it.each(["private", "crew"] as const)("readable %s evidence cannot silently widen to a shared fact", async (kind) => {
    const fixture = factEvidenceFixture();
    const store = new InMemoryHubStore(fixture.dataset);
    // Give the acting seat explicit ownership: this tests promotion, not lack of read access.
    const ownerId = store.snapshot().actors.find((actor) => actor.id === base.actorId)?.ownerId;
    expect(ownerId).toBeTruthy();
    if (kind === "private") {
      markReceiptAudience(store, fixture.receipt.id, { audience: "seat-private", seatOwnerId: ownerId });
    } else {
      const { crew } = store.createResourceCrew({
        workspaceId: base.workspaceId, projectId: base.projectId, actorId: base.actorId, name: "Fact evidence crew"
      });
      markReceiptAudience(store, fixture.receipt.id, { audience: "seat-crew", crewId: crew.id, seatOwnerId: ownerId });
    }
    const before = structuredClone(store.snapshot().facts);
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: fixture.receipt.id });
    expect(result.outcome).toBe("rejected");
    expect(result.output).toMatchObject({ code: "fact_source_audience_expansion" });
    expect(store.snapshot().facts).toEqual(before);
  });

  // Defense-in-depth: rows the production writer cannot create (it upserts one marking per
  // resource and refuses an audience above its ceiling), but a corrupted or hand-edited table could.
  it.each([
    ["a duplicate marking", "fact_source_audience_unknown", (fixture: ReturnType<typeof factEvidenceFixture>) => {
      const marking = pushMalformedMarking(fixture);
      fixture.dataset.resourceMarkings.push({ ...marking, id: "duplicate-marking" });
    }],
    ["a shared audience above its private ceiling", "fact_source_audience_expansion", (fixture: ReturnType<typeof factEvidenceFixture>) => {
      const ownerId = fixture.dataset.actors.find((actor) => actor.id === base.actorId)?.ownerId;
      pushMalformedMarking(fixture, { maxAudience: "seat-private", seatOwnerId: ownerId });
    }]
  ] as const)("defense-in-depth: %s still fails closed", async (_label, code, corrupt) => {
    const fixture = factEvidenceFixture();
    corrupt(fixture);
    const store = new InMemoryHubStore(fixture.dataset);
    const before = structuredClone(store.snapshot().facts);
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: fixture.receipt.id });
    expect(result.outcome).toBe("rejected");
    expect(result.output).toMatchObject({ code });
    expect(store.snapshot().facts).toEqual(before);
  });

  it("requires the actual actor read decision even for an unmarked, scope-derived source", async () => {
    const fixture = factEvidenceFixture();
    const store = new InMemoryHubStore(fixture.dataset);
    const before = structuredClone(store.snapshot().facts);
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: fixture.receipt.id }, { actorId: "missing-actor" });
    expect(result.outcome).toBe("rejected");
    expect(result.output).toMatchObject({ code: "fact_source_not_readable" });
    expect(store.snapshot().facts).toEqual(before);
  });

  it("an explicit marking narrower than the scope wins: a viewer seat cannot cite another seat's private receipt", async () => {
    const fixture = factEvidenceFixture();
    const ownerId = fixture.dataset.actors.find((actor) => actor.id === base.actorId)?.ownerId;
    const reader = fixture.dataset.actors.find((actor) => actor.id === "agent_readonly");
    expect(ownerId).toBeTruthy();
    expect(reader?.ownerId).toBeTruthy();
    expect(reader!.ownerId).not.toBe(ownerId);
    const store = new InMemoryHubStore(fixture.dataset);
    markReceiptAudience(store, fixture.receipt.id, { audience: "seat-private", seatOwnerId: ownerId });
    const before = structuredClone(store.snapshot().facts);
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: fixture.receipt.id }, { actorId: reader!.id });
    expect(result.outcome).toBe("rejected");
    expect(result.output).toMatchObject({ code: "fact_source_not_readable" });
    expect(store.snapshot().facts).toEqual(before);
  });

  it("allows an explicitly workspace-shared source to narrow to the current project", async () => {
    const fixture = factEvidenceFixture();
    fixture.receipt.projectId = undefined;
    const store = new InMemoryHubStore(fixture.dataset);
    markReceiptAudience(store, fixture.receipt.id, { projectId: undefined, audience: "workspace-shared" });
    const result = await recordFactApproved(store, { ...evidenceFactInput, sourceReceiptId: fixture.receipt.id });
    expect(result.decision).toBe("executed");
    expect((result.output as RecordFactOutput).fact).toMatchObject({
      sourceReceiptId: fixture.receipt.id, projectId: base.projectId
    });
  });

  it.each(["sourceReceiptId", "validAt"] as const)("does not silently discard malformed %s", async (key) => {
    for (const value of ["", " ", null, 42, false, [], {}]) {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = structuredClone(store.snapshot().facts);
      const result = await executeFact(store, { ...evidenceFactInput, [key]: value });
      expect(result.outcome).toBe("rejected");
      expect(result.output).toMatchObject({ code: "invalid_fact_input" });
      expect(store.snapshot().facts).toEqual(before);
    }
  });

  it.each(["not-a-date", "2026-99-99", "2026-09-22T12:00:00.001Z"])("invalid/backdating-boundary date %s is no-effect", async (validAt) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot().facts);
    const result = await executeFact(store, { ...evidenceFactInput, validAt });
    expect(result.outcome).toBe("rejected");
    expect(result.output).toMatchObject({ code: "invalid_fact_input" });
    expect(store.snapshot().facts).toEqual(before);
  });

  it.each([
    ["an empty sourceReceiptId", { sourceReceiptId: "" }, /^Fact sourceReceiptId must be a non-empty string/],
    ["an unparseable validAt", { validAt: "not-a-date" }, /^Fact validAt must be a valid timestamp: an RFC 3339 date-time with a timezone/],
    ["a future validAt", { validAt: "2026-09-23T00:00:00+00:00" },
      /^Fact validAt 2026-09-23T00:00:00\.000Z is in the future \(after 2026-09-22T12:00:00\.000Z\)/],
    ["an unknown evidence receipt", { sourceReceiptId: "caller-chosen-evidence-id" }, /^Fact evidence is unavailable/]
  ] as const)("names what failed for %s without echoing caller ids", async (_label, fields, reason) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await executeFact(store, { ...evidenceFactInput, ...fields });
    expect(result.outcome).toBe("rejected");
    const output = result.output as { reason: string };
    expect(output.reason).toMatch(reason);
    expect(output.reason).not.toContain("caller-chosen-evidence-id");
    expect(output.reason).not.toContain("+00:00");
  });

  it("factory accepts past/now/absent validity, stores the normalised instant, and rejects an invalid direct input", () => {
    for (const [validAt, stored] of [
      [undefined, undefined],
      ["2026-01-01T00:00:00Z", "2026-01-01T00:00:00.000Z"],
      ["2026-09-22T12:00:00.000Z", "2026-09-22T12:00:00.000Z"]
    ] as const) {
      expect(createFactRecord({ ...base, ...evidenceFactInput, validAt }).validAt).toBe(stored);
    }
    expect(() => createFactRecord({ ...base, ...evidenceFactInput, validAt: "" })).toThrow(/valid timestamp/);
  });

  // valid_at is a timestamptz. V8's Date.parse admits all of these (a zone-less value in the HOST's
  // zone), so the guard used to let them through and store the raw spelling (F40-2).
  it.each([
    "1", "2026", "Tuesday 5", "June 2025", "2026-01-01", "2026-01-01T00:00:00", "2026-01-01 00:00:00Z",
    "2026-02-30T00:00:00Z", "2026-01-01T24:00:00Z", "2026-13-01T00:00:00Z", "2026-01-01T00:00:00+24:00"
  ])("rejects %j, which is not an RFC 3339 date-time with a timezone", (validAt) => {
    expect(() => createFactRecord({ ...base, ...evidenceFactInput, validAt })).toThrow(/RFC 3339 date-time with a timezone/);
  });

  it.each([
    ["an offset", "2026-01-01T05:30:00+05:30", "2026-01-01T00:00:00.000Z"],
    ["lower-case separators", "2026-01-01t00:00:00z", "2026-01-01T00:00:00.000Z"],
    ["sub-millisecond digits", "2026-01-01T00:00:00.123456Z", "2026-01-01T00:00:00.123Z"]
  ])("accepts %s and stores the normalised UTC instant", (_label, validAt, stored) => {
    expect(createFactRecord({ ...base, ...evidenceFactInput, validAt }).validAt).toBe(stored);
  });

  it("different open-string identities do not collide; real duplicates still do", () => {
    const dataset = createDemoDataset();
    const first = createFactRecord({ ...base, ...evidenceFactInput, entityType: "account|regional", entityId: "north" });
    const second = createFactRecord({ ...base, ...evidenceFactInput, entityType: "account", entityId: "regional|north" });
    dataset.facts = [first, second];
    expect(detectFactConflicts(dataset)).toEqual([]);
    const duplicate = createFactRecord({ ...base, ...evidenceFactInput, entityType: "account|regional", entityId: "north" });
    dataset.facts.push(duplicate);
    const clusters = detectFactConflicts(dataset);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.facts.map((fact) => fact.id)).toEqual([first.id, duplicate.id]);
  });
});

type ScopedReceiptRead = { workspaceId: string; projectId?: string; actorId: string; receiptId: string };

/**
 * A ReceiptLedger for the Supabase hydration window: the cited receipt is durable but NOT in the
 * process snapshot, and only the actor-scoped point read can bring it in, merging it into the
 * dataset the way the Supabase repository merges a loaded row. It answers "absent" for anything
 * outside the requested workspace/project/actor, as the real scoped query does. The unscoped
 * ensureReceiptsLoaded is recorded so a test can prove a caller-supplied id never reaches it.
 */
class WindowedReceiptStore extends InMemoryHubStore {
  readonly scopedReads: ScopedReceiptRead[] = [];
  readonly unscopedReads: string[][] = [];
  private readonly outsideWindow: ToolCallReceipt[];

  constructor(seed: HubDataset, outsideWindow: ToolCallReceipt[]) {
    super(seed);
    this.outsideWindow = outsideWindow;
  }

  async ensureScopedReceiptLoadedById(scope: ScopedReceiptRead): Promise<ToolCallReceipt | undefined> {
    this.scopedReads.push({ ...scope });
    const hit = this.outsideWindow.find((receipt) =>
      receipt.id === scope.receiptId &&
      receipt.workspaceId === scope.workspaceId &&
      receipt.projectId === scope.projectId &&
      receipt.actorId === scope.actorId
    );
    if (hit && !this.dataset.receipts.some((receipt) => receipt.id === hit.id)) {
      this.dataset.receipts.push(structuredClone(hit));
    }
    return hit;
  }

  async ensureReceiptsLoaded(receiptIds: string[]): Promise<ToolCallReceipt[]> {
    this.unscopedReads.push([...receiptIds]);
    return [];
  }
}

/** The stored executed receipt of a real governed hub.record_fact call on a separate store. */
async function executedReceiptFromRealCall(): Promise<ToolCallReceipt> {
  const source = new InMemoryHubStore(createDemoDataset());
  const first = await recordFactApproved(source, {
    entityType: "deal", entityId: "window-source", predicate: "stage", value: "won"
  });
  expect(first.decision).toBe("executed");
  const stored = source.snapshot().receipts.find((receipt) => receipt.id === first.receipt.id);
  expect(stored?.status).toBe("executed");
  return structuredClone(stored!);
}

describe("fact evidence older than the loaded receipt window", () => {
  it("pulls the cited receipt in through the actor-scoped point read, never the unscoped loader", async () => {
    const receipt = await executedReceiptFromRealCall();
    const store = new WindowedReceiptStore(createDemoDataset(), [receipt]);
    expect(store.snapshot().receipts.some((item) => item.id === receipt.id)).toBe(false);

    const result = await recordFactApproved(store, { ...evidenceFactInput, sourceReceiptId: receipt.id });
    expect(result.decision).toBe("executed");
    expect((result.output as RecordFactOutput).fact.sourceReceiptId).toBe(receipt.id);
    expect(store.scopedReads).toContainEqual({
      workspaceId: base.workspaceId, projectId: base.projectId, actorId: base.actorId, receiptId: receipt.id
    });
    expect(store.unscopedReads.flat()).not.toContain(receipt.id);
    const live = findLiveFactsByEntity(store.snapshot(), "account", evidenceFactInput.entityId, "tier", base.workspaceId, base.projectId);
    expect(live.map((fact) => fact.sourceReceiptId)).toEqual([receipt.id]);
  });

  it("falls back to the actor's own workspace-global receipt for a project fact", async () => {
    const receipt = { ...(await executedReceiptFromRealCall()), projectId: undefined };
    const store = new WindowedReceiptStore(createDemoDataset(), [receipt]);
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: receipt.id });
    expect(result.outcome).toBe("executed");
    expect(store.scopedReads).toEqual([
      { workspaceId: base.workspaceId, projectId: base.projectId, actorId: base.actorId, receiptId: receipt.id },
      { workspaceId: base.workspaceId, actorId: base.actorId, receiptId: receipt.id }
    ]);
  });

  it.each([
    ["another actor's", { actorId: "agent_claude_code" }],
    ["another project's", { projectId: "proj_avenoxos" }],
    ["another workspace's", { workspaceId: "foreign-workspace" }]
  ] satisfies Array<[string, Partial<ToolCallReceipt>]>)(
    "%s out-of-window receipt reads as unavailable, not as an existence signal",
    async (_label, overrides) => {
      const receipt = { ...(await executedReceiptFromRealCall()), ...overrides };
      const store = new WindowedReceiptStore(createDemoDataset(), [receipt]);
      const before = structuredClone(store.snapshot().facts);
      const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: receipt.id });
      expect(result.outcome).toBe("rejected");
      expect(result.output).toMatchObject({ code: "fact_source_unavailable" });
      expect(store.snapshot().receipts.some((item) => item.id === receipt.id)).toBe(false);
      expect(store.scopedReads.every((read) =>
        read.workspaceId === base.workspaceId && read.actorId === base.actorId
      )).toBe(true);
      expect(store.unscopedReads.flat()).not.toContain(receipt.id);
      expect(store.snapshot().facts).toEqual(before);
    }
  );

  it("does not read the ledger at all when no evidence is cited", async () => {
    const store = new WindowedReceiptStore(createDemoDataset(), []);
    const result = await executeFact(store, { ...evidenceFactInput });
    expect(result.outcome).toBe("executed");
    expect(store.scopedReads).toEqual([]);
  });
});

/**
 * The Supabase audience window: `resource_scope_bindings` hydrates newest-first, so the cited
 * receipt's durable seat-private marking can sit OUTSIDE the snapshot. Only the targeted
 * audience point read brings it in, and it is written through the production marking writer
 * (markResourceAudience), so the fixture can only hold a marking production can hold.
 */
class WindowedAudienceStore extends InMemoryHubStore {
  readonly audienceReads: Array<{ workspaceId: string; resourceKind: string; resourceIds: readonly string[] }> = [];
  constructor(seed: HubDataset, readonly outsideWindow: Array<{ resourceId: string; audience: "seat-private"; seatOwnerId: string }>) {
    super(seed);
  }

  async ensureResourceAudienceLoaded(input: { workspaceId: string; resourceKind: "receipt"; resourceIds: readonly string[] }): Promise<void> {
    this.audienceReads.push({ ...input, resourceIds: [...input.resourceIds] });
    for (const row of this.outsideWindow) {
      if (input.resourceKind !== "receipt" || !input.resourceIds.includes(row.resourceId)) continue;
      this.markResourceAudience({
        workspaceId: input.workspaceId, projectId: base.projectId, resourceKind: "receipt",
        resourceId: row.resourceId, audience: row.audience, seatOwnerId: row.seatOwnerId
      });
    }
  }
}

describe("fact evidence audience beyond the marking window (F40-1)", () => {
  it.each([
    ["another seat's", "agent_readonly", "fact_source_not_readable"],
    ["the acting seat's own", "agent_codex", "fact_source_audience_expansion"]
  ] as const)("reads %s out-of-window private marking before admitting the receipt", async (_label, actorId, code) => {
    const store = new WindowedAudienceStore(createDemoDataset(), []);
    const seeded = await recordFactApproved(store, { entityType: "account", entityId: "window-private-source", predicate: "owner", value: "ops" });
    const receiptId = seeded.receipt.id;
    const ownerId = store.snapshot().actors.find((actor) => actor.id === base.actorId)!.ownerId!;
    // Durable and private, but absent from the windowed snapshot.
    store.outsideWindow.push({ resourceId: receiptId, audience: "seat-private", seatOwnerId: ownerId });
    expect(store.snapshot().resourceMarkings.some((marking) => marking.resourceId === receiptId)).toBe(false);
    const before = structuredClone(store.snapshot().facts);

    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: receiptId }, { actorId });
    expect(store.audienceReads).toContainEqual({ workspaceId: base.workspaceId, resourceKind: "receipt", resourceIds: [receiptId] });
    expect(result.outcome).toBe("rejected");
    expect(result.output).toMatchObject({ code });
    expect(store.snapshot().facts).toEqual(before);
  });

  it("still admits an unmarked receipt when the authoritative read finds no marking", async () => {
    const store = new WindowedAudienceStore(createDemoDataset(), []);
    const seeded = await recordFactApproved(store, { entityType: "account", entityId: "window-shared-source", predicate: "owner", value: "ops" });
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: seeded.receipt.id });
    expect(store.audienceReads).toHaveLength(1);
    expect(result.outcome).toBe("executed");
  });
});


/**
 * PRLAND-0923-F10 x F40-1. A store WITHOUT the audience point read (the CLI mirror) cannot settle
 * one receipt's markings, so its snapshot horizons must decide: an absence the snapshot cannot
 * vouch for resolves to the owner-only UNKNOWN marking, never the wider scope audience. A store
 * WITH the point read has settled the cited receipt, so the snapshot-wide horizon must not
 * override that answer.
 */
describe("fact evidence audience when the marking snapshot is not complete (L4 x L8)", () => {
  const unavailableHorizon = {
    workspaceId: base.workspaceId,
    state: "unavailable" as const
  };

  it("refuses another seat's evidence on a store without the point read when the horizon cannot vouch for it", async () => {
    const store = new InMemoryHubStore({ ...createDemoDataset(), resourceMarkingHorizons: [unavailableHorizon] });
    const seeded = await recordFactApproved(store, { entityType: "account", entityId: "horizon-source", predicate: "owner", value: "ops" });
    const receiptId = seeded.receipt.id;
    expect(store.snapshot().resourceMarkings.some((marking) => marking.resourceId === receiptId)).toBe(false);
    const before = structuredClone(store.snapshot().facts);

    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: receiptId }, { actorId: "agent_readonly" });
    expect(result.outcome).toBe("rejected");
    expect(result.output).toMatchObject({ code: "fact_source_not_readable" });
    expect(store.snapshot().facts).toEqual(before);
  });

  it("still admits the same unmarked receipt on that store once the horizon is complete", async () => {
    const store = new InMemoryHubStore({
      ...createDemoDataset(),
      resourceMarkingHorizons: [{ ...unavailableHorizon, state: "complete" as const }]
    });
    const seeded = await recordFactApproved(store, { entityType: "account", entityId: "horizon-complete-source", predicate: "owner", value: "ops" });
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: seeded.receipt.id }, { actorId: "agent_readonly" });
    expect(result.outcome).toBe("executed");
  });

  it("trusts the point read over a non-complete horizon: an unmarked receipt is admitted", async () => {
    const store = new WindowedAudienceStore({ ...createDemoDataset(), resourceMarkingHorizons: [unavailableHorizon] }, []);
    const seeded = await recordFactApproved(store, { entityType: "account", entityId: "horizon-pointread-source", predicate: "owner", value: "ops" });
    const result = await executeFact(store, { ...evidenceFactInput, sourceReceiptId: seeded.receipt.id });
    expect(store.audienceReads).toHaveLength(1);
    expect(result.outcome).toBe("executed");
  });
});
