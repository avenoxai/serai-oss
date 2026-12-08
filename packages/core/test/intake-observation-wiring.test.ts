import { describe, expect, it, vi } from "vitest";
import {
  assertScratchpadMetadataBounds,
  createDemoDataset,
  hydrationSectionsForCliCommand,
  InMemoryHubStore,
  intakeObservation,
  pendingScratchpadAudit,
  reconcilePendingScratchpadAudits,
  SCRATCHPAD_PENDING_AUDIT_METADATA_KEY,
  sha256,
  type ScratchpadIntakeContext,
  type ToolCallReceipt
} from "../src/index.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  dataset.scratchpadNoteOccurrences = [];
  dataset.receipts = [];
  return new InMemoryHubStore(dataset);
}

function context(
  store: InMemoryHubStore,
  appendReceipt: (receipt: ToolCallReceipt) => ToolCallReceipt = (receipt) =>
    store.appendReceipt(receipt)
): ScratchpadIntakeContext {
  return {
    dataset: store.snapshot(),
    repository: {
      intakeScratchpadNote: (request) => store.intakeScratchpadNote(request),
      appendScratchpadNote: (note) => store.appendScratchpadNote(note),
      appendReceipt
    },
    ...SCOPE
  };
}

describe("scratchpad intake audit reconciliation", () => {
  it("registers the reconcile verb's bounded hydration diet", () => {
    expect(hydrationSectionsForCliCommand("scratchpad:reconcile-audits")).toEqual([
      "kernel",
      "scratchpad",
      "executionControl"
    ]);
  });

  it("leaves a durable marker after receipt failure and repairs the exact canonical receipt once", async () => {
    const store = freshStore();
    const result = await intakeObservation(
      context(store, () => {
        throw new Error("tool_call_receipts insert failed: TimeoutError");
      }),
      { kind: "friction", area: "scratchpad", body: "Persist the marker before the receipt." },
      { now: "2026-07-24T09:00:00.000Z" }
    );

    expect(result.audit.status).toBe("pending");
    expect(result.audit).toMatchObject({
      reason: expect.stringMatching(/^tool_call_receipts insert failed: TimeoutError$/)
    });
    const durable = store.snapshot().scratchpadNotes.find((note) => note.id === result.note.id);
    expect(durable).toBeDefined();
    const marker = pendingScratchpadAudit(durable!);
    expect(marker).toMatchObject({
      status: "pending",
      receipt: {
        id: result.audit.receipt.id,
        outputHash: sha256(result.note)
      }
    });
    expect(Object.hasOwn(marker!.receipt, "idempotencyKey")).toBe(false);
    expect(marker!.receipt).not.toBe(marker!.receipts?.[0]);
    expect(() => assertScratchpadMetadataBounds(durable!.metadata)).not.toThrow();

    const appendReceipt = vi.spyOn(store, "appendReceipt");
    const dryRun = await reconcilePendingScratchpadAudits(
      { dataset: store.snapshot(), repository: store },
      { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId }
    );
    expect(dryRun).toMatchObject({ dryRun: true, pending: 1, wouldAppend: 1, appended: 0, cleared: 0 });
    expect(appendReceipt).not.toHaveBeenCalled();

    const repaired = await reconcilePendingScratchpadAudits(
      { dataset: store.snapshot(), repository: store },
      { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, dryRun: false }
    );
    expect(repaired).toMatchObject({ dryRun: false, pending: 1, appended: 1, cleared: 1 });
    expect(appendReceipt).toHaveBeenCalledTimes(1);
    expect(store.snapshot().receipts.find((receipt) => receipt.id === result.audit.receipt.id))
      .toMatchObject({ outputHash: sha256(result.note) });
    expect(pendingScratchpadAudit(
      store.snapshot().scratchpadNotes.find((note) => note.id === result.note.id)!
    )).toBeUndefined();

    const replay = await reconcilePendingScratchpadAudits(
      { dataset: store.snapshot(), repository: store },
      { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, dryRun: false }
    );
    expect(replay).toMatchObject({ pending: 0, appended: 0, cleared: 0 });
    expect(appendReceipt).toHaveBeenCalledTimes(1);
  });

  it("retains and repairs every pending receipt when a later occurrence aggregates into the same note", async () => {
    const store = freshStore();
    const failingContext = () => context(store, () => {
      throw new Error("receipt unavailable");
    });
    const observation = {
      kind: "friction" as const,
      area: "scratchpad",
      body: "Repeated canonical observation."
    };
    const first = await intakeObservation(
      failingContext(),
      observation,
      { now: "2026-07-24T09:00:00.000Z" }
    );
    const second = await intakeObservation(
      failingContext(),
      observation,
      { now: "2026-07-24T10:00:00.000Z" }
    );

    expect(second.note.id).toBe(first.note.id);
    expect(second.note.occurrenceCount).toBe(2);
    expect(second.note.metadata?.[SCRATCHPAD_PENDING_AUDIT_METADATA_KEY]).toBeUndefined();
    const marker = pendingScratchpadAudit(
      store.snapshot().scratchpadNotes.find((note) => note.id === second.note.id)!
    );
    expect(marker?.receipts?.map((receipt) => receipt.id)).toEqual([
      first.audit.receipt.id,
      second.audit.receipt.id
    ]);
    expect(first.audit.receipt.outputHash).toBe(sha256(first.note));
    expect(second.audit.receipt.outputHash).toBe(sha256(second.note));

    const appendReceipt = vi.spyOn(store, "appendReceipt");
    const repaired = await reconcilePendingScratchpadAudits(
      { dataset: store.snapshot(), repository: store },
      { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, dryRun: false }
    );
    expect(repaired).toMatchObject({
      pending: 1,
      wouldAppend: 2,
      appended: 2,
      cleared: 1
    });
    expect(appendReceipt).toHaveBeenCalledTimes(2);
    expect(store.snapshot().receipts.map((receipt) => receipt.id)).toEqual([
      first.audit.receipt.id,
      second.audit.receipt.id
    ]);

    const replay = await reconcilePendingScratchpadAudits(
      { dataset: store.snapshot(), repository: store },
      { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, dryRun: false }
    );
    expect(replay).toMatchObject({ pending: 0, appended: 0, cleared: 0 });
    expect(appendReceipt).toHaveBeenCalledTimes(2);
  });

  it("keeps project reconciliation from mutating workspace-global pending notes", async () => {
    const store = freshStore();
    const failReceipt = () => {
      throw new Error("receipt unavailable");
    };
    const project = await intakeObservation(
      context(store, failReceipt),
      { kind: "bug", area: "scope", body: "Project pending audit." }
    );
    const global = await intakeObservation(
      { ...context(store, failReceipt), projectId: undefined },
      { kind: "bug", area: "scope", body: "Global pending audit." }
    );

    const repaired = await reconcilePendingScratchpadAudits(
      { dataset: store.snapshot(), repository: store },
      { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, dryRun: false }
    );

    expect(repaired).toMatchObject({
      scanned: 1,
      pending: 1,
      appended: 1,
      noteIds: [project.note.id]
    });
    expect(pendingScratchpadAudit(
      store.snapshot().scratchpadNotes.find((note) => note.id === project.note.id)!
    )).toBeUndefined();
    expect(pendingScratchpadAudit(
      store.snapshot().scratchpadNotes.find((note) => note.id === global.note.id)!
    )).toMatchObject({ status: "pending" });
  });

  it("clears a stale marker without appending when the authoritative receipt already exists", async () => {
    const store = freshStore();
    let fail = true;
    const result = await intakeObservation(
      context(store, (receipt) => {
        if (fail) throw new Error("receipt unavailable");
        return store.appendReceipt(receipt);
      }),
      { kind: "bug", area: "scratchpad", body: "The receipt can land before marker cleanup." }
    );
    fail = false;
    store.appendReceipt(result.audit.receipt);
    const appendReceipt = vi.spyOn(store, "appendReceipt");

    const repaired = await reconcilePendingScratchpadAudits(
      { dataset: store.snapshot(), repository: store },
      { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, dryRun: false }
    );

    expect(repaired).toMatchObject({ pending: 1, appended: 0, alreadyRecorded: 1, cleared: 1 });
    expect(appendReceipt).not.toHaveBeenCalled();
  });

  it("rejects malformed markers and repair failures with exact note-scoped messages", async () => {
    const malformedStore = freshStore();
    const created = malformedStore.createScratchpadNote({
      dataset: malformedStore.snapshot(),
      ...SCOPE,
      body: "Malformed marker"
    }).record;
    malformedStore.appendScratchpadNote({
      ...created,
      metadata: { [SCRATCHPAD_PENDING_AUDIT_METADATA_KEY]: { status: "pending" } }
    });
    await expect(reconcilePendingScratchpadAudits(
      { dataset: malformedStore.snapshot(), repository: malformedStore },
      { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, dryRun: false }
    )).rejects.toThrow(
      new RegExp(`^Scratchpad note ${created.id} has an invalid pending audit marker\\.$`)
    );

    const failingStore = freshStore();
    const pending = await intakeObservation(
      context(failingStore, () => {
        throw new Error("receipt unavailable");
      }),
      { kind: "bug", area: "scratchpad", body: "Repair must report the canonical note." }
    );
    await expect(reconcilePendingScratchpadAudits(
      {
        dataset: failingStore.snapshot(),
        repository: {
          appendScratchpadNote: (note) => failingStore.appendScratchpadNote(note),
          appendReceipt: () => {
            throw new Error("ledger still unavailable");
          }
        }
      },
      { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, dryRun: false }
    )).rejects.toThrow(
      new RegExp(
        `^Scratchpad audit reconciliation failed for note ${pending.note.id}: ledger still unavailable$`
      )
    );
  });

  it("removes the operational marker on a clean write without changing canonical metadata", async () => {
    const store = freshStore();
    const result = await intakeObservation(
      context(store),
      {
        kind: "friction",
        area: "scratchpad",
        body: "Clean path",
        metadata: { source: "test" }
      }
    );

    expect(result.audit.status).toBe("recorded");
    expect(result.note.metadata).toEqual({
      source: "test",
      severityDefaulted: true,
      scratchpadContentKeyV2: { title: null, toolName: null }
    });
    expect(store.snapshot().scratchpadNotes.find((note) => note.id === result.note.id)?.metadata)
      .toEqual({
        source: "test",
        severityDefaulted: true,
        scratchpadContentKeyV2: { title: null, toolName: null }
      });
  });
});
