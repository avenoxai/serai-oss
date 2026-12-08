import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  applyMem0ImportPlan,
  confirmMemoryOffload,
  createMem0OffloadCandidate,
  planMem0Import,
  type Mem0ImportItem,
  type Mem0ImportRecord
} from "../src/mem0.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import type { HubDataset } from "../src/types.js";

const WS = "ws_demo";
const PROJ = "proj_serai";
const ACTOR = "agent_codex";

describe("imported mem0 world-validity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T13:00:00.000Z"));
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each(["validUntil", "valid_until"])("retains %s in the proposed native acceptance", key => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.importMem0Records({
      workspaceId: WS, projectId: PROJ, actorId: ACTOR, apply: true,
      records: [{ id: "expired_import", memory: "expiryimport canonical memory evidence",
        metadata: { [key]: "2026-07-10T12:00:00Z" } }]
    });
    expect(result.reconciliationProposals).toHaveLength(1);
    expect(result.reconciliationProposals![0]!.candidate?.validity).toEqual({ validUntil: "2026-07-10T12:00:00Z" });
    expect(store.snapshot().memories.some(memory => memory.content === "expiryimport canonical memory evidence")).toBe(false);
  });

  it.each([undefined, "", "not-a-date"])("treats legacy invalid expiry %j as no expiry", validUntil => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.importMem0Records({
      workspaceId: WS, projectId: PROJ, actorId: ACTOR, apply: true,
      records: [{ id: "legacy_import", memory: "expiryimport canonical memory evidence", metadata: { validUntil } }]
    });
    expect(result.reconciliationProposals![0]!.candidate).not.toHaveProperty("validity");
  });

  it("bounds imported validity by an earlier provider retirement", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.importMem0Records({
      workspaceId: WS, projectId: PROJ, actorId: ACTOR, apply: true,
      records: [{ id: "retired_import", memory: "expiryimport canonical memory evidence", metadata: {
        validUntil: "2026-07-11T13:00:00Z", invalidAt: "2026-07-10T12:00:00Z"
      } }]
    });
    expect(result.reconciliationProposals![0]!.candidate?.validity).toEqual({ validUntil: "2026-07-10T12:00:00Z" });
  });
});

function record(over: Partial<Mem0ImportRecord> & { id: string }): Mem0ImportRecord {
  return { memory: `fact ${over.id}`, ...over };
}

// memories the demo seed did NOT contain — we always assert on deltas / our own ids so the
// suite survives new fixture records (resilient-fixtures rule).
function importedFor(dataset: HubDataset, externalId: string) {
  return (dataset.memoryOffloadCandidates ?? []).find((c) => c.metadata?.externalMemoryId === externalId);
}

describe("planMem0Import", () => {
  it("maps a record to hub fields, preferring mem0 metadata namespace/subject", () => {
    const plan = planMem0Import(createDemoDataset(), {
      workspaceId: WS,
      projectId: PROJ,
      records: [record({ id: "m1", memory: "the operator prefers dark mode", metadata: { namespace: "user.pref", subject: "theme", confidence: 0.9 }, categories: ["preferences"], created_at: "2026-01-02T00:00:00.000Z" })]
    });
    expect(plan.toImport).toHaveLength(1);
    const item = plan.toImport[0]!;
    expect(item).toMatchObject<Partial<Mem0ImportItem>>({
      externalMemoryId: "m1",
      namespace: "user.pref",
      subject: "theme#mem0:m1",
      content: "the operator prefers dark mode",
      confidence: 0.9,
      source: "human-import"
    });
    expect(item.extraMetadata).toMatchObject({
      importedFrom: "mem0",
      externalMemoryId: "m1",
      mem0Categories: ["preferences"],
      mem0CreatedAt: "2026-01-02T00:00:00.000Z"
    });
    expect(plan.skipped).toEqual([]);
    expect(plan.alreadyImported).toEqual([]);
  });

  it("falls back to namespace 'mem0.import' and a STABLE 'mem0:<id>' subject so distinct records never collide", () => {
    const plan = planMem0Import(createDemoDataset(), {
      workspaceId: WS,
      records: [record({ id: "a" }), record({ id: "b" })]
    });
    expect(plan.toImport.map((i) => [i.namespace, i.subject])).toEqual([
      ["mem0.import", "mem0:a"],
      ["mem0.import", "mem0:b"]
    ]);
  });

  it.each([
    ["memory", { id: "c1", memory: "from memory", text: undefined, content: undefined }],
    ["text", { id: "c2", memory: undefined, text: "from text" }],
    ["content", { id: "c3", memory: undefined, text: undefined, content: "from content" }]
  ])("reads content from the %s field", (_label, rec) => {
    const plan = planMem0Import(createDemoDataset(), { workspaceId: WS, records: [rec as Mem0ImportRecord] });
    expect(plan.toImport).toHaveLength(1);
    expect(plan.toImport[0]!.content).toMatch(/^from /);
  });

  it.each([
    ["empty content", { id: "e1", memory: "   " }],
    ["missing id", { id: "", memory: "orphan" }]
  ])("skips %s with reason 'empty'", (_label, rec) => {
    const plan = planMem0Import(createDemoDataset(), { workspaceId: WS, records: [rec as Mem0ImportRecord] });
    expect(plan.toImport).toEqual([]);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]!.reason).toBe("empty");
  });

  it("skips a duplicate external id WITHIN the same batch (reason 'duplicate-in-batch')", () => {
    const plan = planMem0Import(createDemoDataset(), {
      workspaceId: WS,
      records: [record({ id: "dup", memory: "first" }), record({ id: "dup", memory: "second" })]
    });
    expect(plan.toImport).toHaveLength(1);
    expect(plan.toImport[0]!.content).toBe("first");
    expect(plan.skipped).toEqual([{ id: "dup", reason: "duplicate-in-batch" }]);
  });

  it("reports an external id already staged in scope as alreadyImported, never re-planned", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    store.importMem0Records({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, apply: true, records: [record({ id: "seen" })] });

    const plan = planMem0Import(store.snapshot(), { workspaceId: WS, projectId: PROJ, records: [record({ id: "seen", memory: "changed" })] });
    expect(plan.toImport).toEqual([]);
    expect(plan.alreadyImported).toEqual(["seen"]);
  });

  it("re-plans a staged-but-unconfirmed external id after an interrupted apply", () => {
    const dataset = createDemoDataset();
    const records = [record({ id: "ok-1" }), record({ id: "stranded" }), record({ id: "retry-later" })];
    const plan = planMem0Import(dataset, { workspaceId: WS, projectId: PROJ, records });
    let confirmCalls = 0;

    expect(() =>
      applyMem0ImportPlan(plan, {
        createCandidate: (item) => {
          const { candidate } = createMem0OffloadCandidate({
            dataset,
            workspaceId: WS,
            projectId: PROJ,
            actorId: ACTOR,
            namespace: item.namespace,
            subject: item.subject,
            content: item.content,
            confidence: item.confidence,
            source: item.source,
            extraMetadata: item.extraMetadata
          });
          dataset.memoryOffloadCandidates.push(candidate);
          return candidate;
        },
        confirm: (candidateId) => {
          confirmCalls += 1;
          if (confirmCalls === 2) throw new Error("simulated confirm failure");
          const confirmed = confirmMemoryOffload(dataset, { workspaceId: WS, projectId: PROJ, actorId: ACTOR, candidateId });
          dataset.memories.push(confirmed.memory);
          return { memoryId: confirmed.memory.id };
        }
      })
    ).toThrow(/simulated confirm failure/);

    expect(importedFor(dataset, "ok-1")?.status).toBe("offloaded");
    expect(importedFor(dataset, "stranded")?.status).toBe("candidate");

    const retry = planMem0Import(dataset, { workspaceId: WS, projectId: PROJ, records });
    expect(retry.alreadyImported).toEqual(["ok-1"]);
    expect(retry.toImport.map((item) => item.externalMemoryId)).toEqual(["stranded", "retry-later"]);
  });

  it("dedup follows Serai scope visibility: a global import is seen by a project plan, but not vice-versa", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.importMem0Records({ workspaceId: WS, actorId: ACTOR, apply: true, records: [record({ id: "g" })] }); // global import

    // a global memory is visible within a project, so re-importing it into the project is a dedup hit
    const projectPlan = planMem0Import(store.snapshot(), { workspaceId: WS, projectId: PROJ, records: [record({ id: "g" })] });
    expect(projectPlan.alreadyImported).toEqual(["g"]);
    expect(projectPlan.toImport).toEqual([]);

    // a project-scoped import is NOT visible at global scope, so it can still be planned globally
    store.importMem0Records({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, apply: true, records: [record({ id: "p" })] });
    const globalPlan = planMem0Import(store.snapshot(), { workspaceId: WS, records: [record({ id: "p" })] });
    expect(globalPlan.toImport).toHaveLength(1);
    expect(globalPlan.alreadyImported).toEqual([]);
  });

  it("skips secret-shaped or oversized content with reason 'unsafe'", () => {
    const plan = planMem0Import(createDemoDataset(), {
      workspaceId: WS,
      records: [
        record({ id: "big", memory: "x".repeat(8_001) }),
        record({ id: "secret", memory: "token sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx do not store" }),
        record({ id: "ok", memory: "a perfectly safe durable fact" })
      ]
    });
    expect(plan.toImport.map((i) => i.externalMemoryId)).toEqual(["ok"]);
    expect(plan.skipped.find((s) => s.id === "big")?.reason).toBe("unsafe");
    expect(plan.skipped.find((s) => s.id === "secret")?.reason).toBe("unsafe");
  });

  it("sanitizes imported metadata before it can be staged", () => {
    const plan = planMem0Import(createDemoDataset(), {
      workspaceId: WS,
      records: [
        record({
          id: "sensitive-meta",
          memory: "a safe durable imported fact",
          categories: ["preferences", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"],
          metadata: {
            namespace: "project.fact",
            subject: "safe",
            confidence: 0.8,
            token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
            nested: {
              authorization: "Bearer sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
              ok: "visible"
            },
            note: "literal sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
          }
        })
      ]
    });

    const metadata = plan.toImport[0]!.extraMetadata;
    const mem0Metadata = metadata.mem0Metadata as Record<string, unknown>;
    const nested = mem0Metadata.nested as Record<string, unknown>;

    expect(metadata.externalMemoryId).toBe("sensitive-meta");
    expect(mem0Metadata.token).toBeUndefined();
    expect(nested.authorization).toBeUndefined();
    expect(nested.ok).toBe("visible");
    expect(JSON.stringify(metadata)).not.toContain("sk-FAKE_TEST_TOKEN");
    // G193: the envelope redactor is surgical and emits the NAMED marker for a credential class
    // it can identify ("[REDACTED:openai-key]") and the anonymous "[redacted]" otherwise. The
    // invariant is "a redaction marker replaced the secret", not one specific marker spelling.
    expect(JSON.stringify(metadata)).toMatch(/\[(?:redacted|REDACTED:[^\]]+)\]/);
  });

  it.each([
    ["a number", 0.42, 0.42],
    ["a numeric string", "0.31", 0.31],
    ["above 1 (clamped)", 1.9, 1],
    ["below 0 (clamped)", -2, 0],
    ["non-numeric (default)", "high", 0.7],
    ["absent (default)", undefined, 0.7]
  ])("derives confidence from metadata when it is %s", (_label, raw, expected) => {
    const metadata = raw === undefined ? {} : { confidence: raw };
    const plan = planMem0Import(createDemoDataset(), { workspaceId: WS, records: [record({ id: "conf", metadata })] });
    expect(plan.toImport[0]!.confidence).toBeCloseTo(expected, 5);
  });

  it("tolerates an empty/absent records array", () => {
    expect(planMem0Import(createDemoDataset(), { workspaceId: WS, records: [] }).toImport).toEqual([]);
    expect(planMem0Import(createDemoDataset(), { workspaceId: WS, records: undefined as unknown as Mem0ImportRecord[] }).toImport).toEqual([]);
  });
});

describe("applyMem0ImportPlan", () => {
  it("invokes create+confirm per item and collects the written ids", () => {
    const plan = planMem0Import(createDemoDataset(), { workspaceId: WS, records: [record({ id: "p1" }), record({ id: "p2" })] });
    const calls: string[] = [];
    const result = applyMem0ImportPlan(plan, {
      createCandidate: (item) => {
        calls.push(`create:${item.externalMemoryId}`);
        return { id: `cand_${item.externalMemoryId}` };
      },
      confirm: (candidateId) => {
        calls.push(`confirm:${candidateId}`);
        return { memoryId: `mem_${candidateId}` };
      }
    });
    expect(calls).toEqual(["create:p1", "confirm:cand_p1", "create:p2", "confirm:cand_p2"]);
    expect(result.candidateIds).toEqual(["cand_p1", "cand_p2"]);
    expect(result.memoryIds).toEqual(["mem_cand_p1", "mem_cand_p2"]);
    expect(result.imported).toBe(2);
  });

  it("does not count a confirm that returns no memoryId (idempotent re-confirm)", () => {
    const plan = planMem0Import(createDemoDataset(), { workspaceId: WS, records: [record({ id: "p1" })] });
    const result = applyMem0ImportPlan(plan, {
      createCandidate: (item) => ({ id: `cand_${item.externalMemoryId}` }),
      confirm: () => ({ memoryId: undefined })
    });
    expect(result.imported).toBe(0);
    expect(result.candidateIds).toHaveLength(1);
    expect(result.memoryIds).toEqual([]);
  });
});

describe("InMemoryHubStore.importMem0Records", () => {
  it("allows a viewer to plan but rejects apply before any durable mutation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const beforeMemoryIds = store.snapshot().memories.map((memory) => memory.id);
    const beforeCandidateIds = store.snapshot().memoryOffloadCandidates.map((candidate) => candidate.id);
    const beforeReceiptIds = store.snapshot().receipts.map((receipt) => receipt.id);
    const records = [record({ id: "viewer-import", memory: "viewer must not persist this" })];

    const plan = store.importMem0Records({
      workspaceId: WS,
      projectId: PROJ,
      actorId: "agent_readonly",
      records
    });
    expect(plan).toMatchObject({ mode: "plan", planned: 1, imported: 0 });

    expect(() => store.importMem0Records({
      workspaceId: WS,
      projectId: PROJ,
      actorId: "agent_readonly",
      apply: true,
      records
    })).toThrow(/workspace owner or admin/i);

    const after = store.snapshot();
    expect(after.memories.map((memory) => memory.id)).toEqual(beforeMemoryIds);
    expect(after.memoryOffloadCandidates.map((candidate) => candidate.id)).toEqual(beforeCandidateIds);
    expect(after.receipts.map((receipt) => receipt.id)).toEqual(beforeReceiptIds);
  });

  it("apply:false plans without writing anything", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().memories.length;
    const beforeCandidates = store.snapshot().memoryOffloadCandidates.length;

    const result = store.importMem0Records({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, records: [record({ id: "dry" })] });

    expect(result.mode).toBe("plan");
    expect(result.planned).toBe(1);
    expect(result.imported).toBe(0);
    expect(result.memoryIds).toEqual([]);
    expect(store.snapshot().memories.length).toBe(before);
    expect(store.snapshot().memoryOffloadCandidates.length).toBe(beforeCandidates);
  });

  it("apply:true stages a human-import candidate and explicit reconciliation proposal", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().memories.length;

    const result = store.importMem0Records({
      workspaceId: WS,
      projectId: PROJ,
      actorId: ACTOR,
      apply: true,
      records: [record({ id: "k1", memory: "ship cleanly", metadata: { namespace: "project.fact", subject: "deploy", confidence: 0.88 } })]
    });

    expect(result.mode).toBe("apply");
    expect(result.imported).toBe(1);
    expect(result.memoryIds).toEqual([]);
    expect(result.candidateIds).toHaveLength(1);
    expect(store.snapshot().memories.length).toBe(before);
    expect(result.reconciliationProposals).toEqual([
      expect.objectContaining({
        operation: "ADD",
        candidate: expect.objectContaining({
          namespace: "project.fact",
          subject: "deploy#mem0:k1",
          content: "ship cleanly",
          source: "integration",
          confidence: 0.88
        })
      })
    ]);

    const candidate = importedFor(store.snapshot(), "k1")!;
    expect(candidate.source).toBe("human-import");
    expect(candidate.metadata).toMatchObject({ importedFrom: "mem0", externalMemoryId: "k1", provider: "mem0" });
    // the fixed security flag survives even though extraMetadata is merged underneath it
    expect(candidate.metadata?.rawSecretsAllowed).toBe(false);
  });

  it("does not persist raw imported metadata secrets on apply", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.importMem0Records({
      workspaceId: WS,
      projectId: PROJ,
      actorId: ACTOR,
      apply: true,
      records: [
        record({
          id: "apply-sensitive-meta",
          memory: "a safe durable imported fact",
          metadata: {
            namespace: "project.fact",
            subject: "safe",
            token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
            nested: {
              authorization: "Bearer sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
              ok: "visible"
            }
          }
        })
      ]
    });

    const candidate = importedFor(store.snapshot(), "apply-sensitive-meta")!;
    expect(result.imported).toBe(1);
    expect(JSON.stringify(candidate.metadata)).not.toContain("sk-FAKE_TEST_TOKEN");
    expect(candidate.metadata?.externalMemoryId).toBe("apply-sensitive-meta");
    expect((candidate.metadata?.mem0Metadata as Record<string, unknown>).token).toBeUndefined();
  });

  it("is idempotent: re-importing the same external ids writes no duplicate candidates or proposals", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = store.importMem0Records({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, apply: true, records: [record({ id: "a" }), record({ id: "b" })] });
    expect(first.imported).toBe(2);
    const afterFirst = store.snapshot().memories.length;
    const candidatesAfterFirst = store.snapshot().memoryOffloadCandidates.length;

    const second = store.importMem0Records({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, apply: true, records: [record({ id: "a" }), record({ id: "b" }), record({ id: "c" })] });
    expect(second.alreadyImported.sort()).toEqual(["a", "b"]);
    expect(second.imported).toBe(1); // only the new 'c'
    expect(store.snapshot().memories.length).toBe(afterFirst);
    expect(store.snapshot().memoryOffloadCandidates.length).toBe(candidatesAfterFirst + 1);
    expect(second.reconciliationProposals).toHaveLength(1);
  });

  it("stages distinct mem0 ids as independent reconciliation proposals", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.importMem0Records({
      workspaceId: WS,
      projectId: PROJ,
      actorId: ACTOR,
      apply: true,
      records: [record({ id: "s1", memory: "fact one" }), record({ id: "s2", memory: "fact two" })]
    });
    expect(result.memoryIds).toEqual([]);
    expect(result.reconciliationProposals).toHaveLength(2);
    expect(new Set(result.reconciliationProposals?.map((proposal) => proposal.candidate?.subject))).toEqual(
      new Set(["mem0:s1", "mem0:s2"])
    );
  });

  it("keeps colliding metadata subjects distinct in staged reconciliation proposals", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.importMem0Records({
      workspaceId: WS,
      projectId: PROJ,
      actorId: ACTOR,
      apply: true,
      records: [
        record({ id: "meta-1", memory: "first imported fact", metadata: { namespace: "project.fact", subject: "shared" } }),
        record({ id: "meta-2", memory: "second imported fact", metadata: { namespace: "project.fact", subject: "shared" } })
      ]
    });

    expect(result.memoryIds).toEqual([]);
    expect(result.reconciliationProposals).toHaveLength(2);
    expect(new Set(result.reconciliationProposals?.map((proposal) => proposal.candidate?.subject))).toEqual(
      new Set(["shared#mem0:meta-1", "shared#mem0:meta-2"])
    );
  });

  it("skips unsafe records but still imports the safe ones in the same batch", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().memories.length;
    const result = store.importMem0Records({
      workspaceId: WS,
      projectId: PROJ,
      actorId: ACTOR,
      apply: true,
      records: [record({ id: "safe", memory: "durable fact" }), record({ id: "huge", memory: "y".repeat(8_001) })]
    });
    expect(result.imported).toBe(1);
    expect(result.skipped).toEqual([{ id: "huge", reason: "unsafe" }]);
    expect(store.snapshot().memories.length).toBe(before);
    expect(result.reconciliationProposals).toHaveLength(1);
  });

  it("writes governed receipts for the import (offload + confirm per record)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().receipts.length;
    store.importMem0Records({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, apply: true, records: [record({ id: "r1" })] });
    const after = store.snapshot().receipts.slice(before);
    expect(after.map((r) => r.toolName)).toEqual(expect.arrayContaining(["hub_offload_memory_to_mem0", "hub_confirm_memory_offload"]));
  });
});

describe("JsonlHubStore.importMem0Records (inherited + persisted)", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("persists acknowledged import candidates without bypassing hub-memory acceptance", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-mem0-import-"));
    tempDirs.push(dir);
    const filePath = join(dir, "events.jsonl");

    const first = new JsonlHubStore(createDemoDataset(), filePath);
    const result = first.importMem0Records({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, apply: true, records: [record({ id: "persist-1", memory: "survives reload" })] });
    expect(result.imported).toBe(1);

    const second = new JsonlHubStore(createDemoDataset(), filePath);
    expect(result.memoryIds).toEqual([]);
    expect(result.reconciliationProposals?.[0]?.candidate?.content).toBe("survives reload");
    const candidate = second.snapshot().memoryOffloadCandidates.find(
      (item) => item.metadata?.externalMemoryId === "persist-1"
    );
    expect(candidate).toMatchObject({ status: "offloaded", content: "survives reload" });
    expect(second.snapshot().memories.some((memory) => memory.content === "survives reload")).toBe(false);

    // and idempotency holds across the reload (the candidate's externalMemoryId persisted)
    const rerun = second.importMem0Records({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, apply: true, records: [record({ id: "persist-1" })] });
    expect(rerun.alreadyImported).toEqual(["persist-1"]);
    expect(rerun.imported).toBe(0);
  });
});
