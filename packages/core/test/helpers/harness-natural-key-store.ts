// A store double for claims about agent_harness_profiles that InMemoryHubStore cannot see.
//
// InMemoryHubStore upserts a harness profile by id only. Postgres carries two partial unique
// indexes on the table (supabase/migrations/20260516000100_initial_hub_schema.sql):
//   agent_harness_profiles_global_surface_idx  on (workspace_id, surface) where scope = 'global'
//   agent_harness_profiles_project_surface_idx on (project_id, surface)   where scope = 'project'
// and the Supabase repository upserts on the primary key, so a second row for one natural key is an
// insert that fails with 23505. The Supabase store also has a particular write TIMING: an append
// mutates the in-process dataset immediately and the durable write fails later, at flush, where the
// receipt-void settlement seam (`beginReceiptVoidGuard` / `enqueueReceiptVoidOnFailure`) runs.
//
// This double reproduces exactly those two things and nothing else: a durable row map checked
// against both indexes, and flush-time failure with guarded void settlement in the same shape the
// Supabase store writes. It does not mock the database, node:crypto or any @serai/core internal;
// everything else is the real InMemoryHubStore.

import type { ReceiptVoidOnFailureInput } from "../../src/receipt.js";
import { InMemoryHubStore } from "../../src/store/in-memory.js";
import type { AgentHarnessProfile, HubDataset, ResourceVersionRecord, ToolCallReceipt } from "../../src/types.js";
import { randomUUID } from "node:crypto";

export const HARNESS_NATURAL_KEY_INDEXES = [
  "agent_harness_profiles_global_surface_idx",
  "agent_harness_profiles_project_surface_idx"
] as const;

function naturalKey(profile: AgentHarnessProfile): { index: (typeof HARNESS_NATURAL_KEY_INDEXES)[number]; key: string } {
  return profile.scope === "project"
    ? { index: "agent_harness_profiles_project_surface_idx", key: `${profile.projectId}|${profile.surface}` }
    : { index: "agent_harness_profiles_global_surface_idx", key: `${profile.workspaceId}|${profile.surface}` };
}

export class UniqueViolation extends Error {
  readonly code = "23505";
  constructor(readonly index: string) {
    super(`duplicate key value violates unique constraint "${index}"`);
    this.name = "UniqueViolation";
  }
}

export class HarnessNaturalKeyStore extends InMemoryHubStore {
  /** What the database holds, by id. Seeded from the dataset the store starts with. */
  readonly durableHarnessProfiles = new Map<string, AgentHarnessProfile>();
  private sequence = 0;
  private readonly failedSequences = new Set<number>();
  private pendingFailure: Error | undefined;
  private settlements: Array<() => void> = [];
  /** Test switch: fail the next durable harness-profile write for a reason other than the index. */
  failNextHarnessWrite: Error | undefined;

  constructor(dataset: HubDataset) {
    super(dataset);
    for (const profile of dataset.harnessProfiles) this.durableHarnessProfiles.set(profile.id, profile);
  }

  override appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
    this.sequence += 1;
    return super.appendReceipt(receipt);
  }

  override appendResourceVersion(version: ResourceVersionRecord): ResourceVersionRecord {
    this.sequence += 1;
    return super.appendResourceVersion(version);
  }

  override appendHarnessProfile(profile: AgentHarnessProfile): AgentHarnessProfile {
    const sequence = ++this.sequence;
    // Like the Supabase repository: the in-process dataset changes now, the durable write later.
    const stored = super.appendHarnessProfile(profile);
    const injected = this.failNextHarnessWrite;
    this.failNextHarnessWrite = undefined;
    const { index, key } = naturalKey(profile);
    const collision = [...this.durableHarnessProfiles.values()].find((row) => row.id !== profile.id && naturalKey(row).index === index && naturalKey(row).key === key);
    const failure = injected ?? (collision ? new UniqueViolation(index) : undefined);
    if (failure) {
      this.failedSequences.add(sequence);
      this.pendingFailure ??= failure;
    } else {
      this.durableHarnessProfiles.set(profile.id, profile);
    }
    return stored;
  }

  beginReceiptVoidGuard(): unknown {
    return this.sequence + 1;
  }

  /** The Supabase settlement shape: compensate first, then a chained failed receipt voiding the original. */
  enqueueReceiptVoidOnFailure(input: ReceiptVoidOnFailureInput): void {
    const start = typeof input.guard === "number" ? input.guard : 1;
    const end = this.sequence;
    this.settlements.push(() => {
      if (![...this.failedSequences].some((sequence) => sequence >= start && sequence <= end)) return;
      input.compensate?.();
      const now = new Date().toISOString();
      this.appendReceipt({
        ...input.receipt,
        id: randomUUID(),
        status: "failed",
        startedAt: now,
        completedAt: now,
        outputHash: undefined,
        idempotencyKey: undefined,
        sequence: undefined,
        previousReceiptHash: undefined,
        receiptHash: undefined,
        safeSummary: undefined,
        metadata: { ...(input.receipt.metadata ?? {}), voids: input.receipt.id, voidReason: input.voidReason }
      });
    });
  }

  async flush(): Promise<void> {
    const settlements = this.settlements;
    this.settlements = [];
    for (const settle of settlements) settle();
    this.failedSequences.clear();
    const failure = this.pendingFailure;
    this.pendingFailure = undefined;
    if (failure) throw failure;
  }
}
