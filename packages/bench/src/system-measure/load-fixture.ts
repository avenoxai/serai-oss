import { createEmptyDataset, createReceipt, hashReceipt, sha256, type ToolCallReceipt } from "@serai/core";
import { MICRO_FROZEN_NOW, withFrozenClock } from "../micro/clock.js";

export type StoreLoadKind = "jsonl" | "sqlite";
export interface StoreLoadConfiguration {
  seedReceipts: number;
  operationsPerWriter: number;
  writers: number;
  ledgerCount: number;
  hotLedgerPercent: number;
  payloadBytes: number;
  readEvery: number;
  timeoutMs: number;
}

/** Opt-in only: the original system-measure workload is unchanged when storeLoad is absent. */
export const DEFAULT_STORE_LOAD_CONFIGURATION: StoreLoadConfiguration = {
  seedReceipts: 256, operationsPerWriter: 64, writers: 2, ledgerCount: 16,
  hotLedgerPercent: 80, payloadBytes: 128, readEvery: 8, timeoutMs: 60_000
};

export function validateStoreLoadConfiguration(value: unknown): asserts value is StoreLoadConfiguration {
  const bounds: Record<keyof StoreLoadConfiguration, readonly [number, number]> = {
    seedReceipts: [0, 100_000], operationsPerWriter: [1, 2_000], writers: [1, 8], ledgerCount: [1, 1_000],
    hotLedgerPercent: [0, 100], payloadBytes: [0, 65_536], readEvery: [1, 2_000], timeoutMs: [100, 300_000]
  };
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== Object.keys(bounds).sort().join(",")) {
    throw new Error("storeLoad requires exactly the declared fixture configuration fields");
  }
  const configuration = value as StoreLoadConfiguration;
  for (const key of Object.keys(bounds) as Array<keyof StoreLoadConfiguration>) {
    const value = configuration[key];
    const [minimum, maximum] = bounds[key];
    if (!Number.isInteger(value) || value < minimum || value > maximum) {
      throw new Error(`storeLoad.${key} must be an integer in ${minimum}..${maximum}`);
    }
  }
  if (configuration.readEvery > configuration.operationsPerWriter) throw new Error("storeLoad.readEvery must allow at least one read per writer");
  if (configuration.ledgerCount === 1 && configuration.hotLedgerPercent !== 100) throw new Error("One ledger requires hotLedgerPercent=100");
  if (expectedLoadReceipts(configuration) * configuration.payloadBytes > 64 * 1024 * 1024) {
    throw new Error("storeLoad retained fixture payload exceeds 64 MiB; reduce size or payloadBytes");
  }
}

export function expectedLoadReceipts(configuration: StoreLoadConfiguration): number {
  return configuration.seedReceipts + configuration.writers * configuration.operationsPerWriter;
}

export function loadLedger(configuration: StoreLoadConfiguration, writer: number, index: number): number {
  if (configuration.ledgerCount === 1) return 0;
  // A fixed, permuted hundred-operation cycle spreads hot accesses through each writer's burst.
  // Ledger 0 receives the requested share; the remaining accesses rotate over other ledgers.
  const ticket = (index * 37 + (writer + 1) * 17) % 100;
  return ticket < configuration.hotLedgerPercent ? 0 : 1 + (index + writer + 1) % (configuration.ledgerCount - 1);
}

export function loadReceipt(configuration: StoreLoadConfiguration, writer: number, index: number): ToolCallReceipt {
  const ledger = loadLedger(configuration, writer, index);
  const id = `receipt_store_load_${writer < 0 ? "seed" : `writer_${writer}`}_${index}`;
  const unit = "fixture payload ";
  const payload = unit.repeat(Math.ceil(configuration.payloadBytes / unit.length)).slice(0, configuration.payloadBytes);
  return withFrozenClock(MICRO_FROZEN_NOW, () => createReceipt({
    id, workspaceId: "ws_store_load", projectId: "project_store_load", actorId: "agent_store_load",
    sessionId: `session_store_load_${ledger}`, toolName: "measure.fixture.read", riskLevel: "read", status: "executed",
    input: { writer, index, ledger }, idempotencyKey: id, metadata: { fixturePayload: payload, writer, index, ledger }
  }));
}

export function storeLoadFixtureDigest(kind: StoreLoadKind, configuration: StoreLoadConfiguration): string {
  return sha256({ version: "store-load-fixture.v1", kind, configuration, seed: createEmptyDataset(),
    workerEntry: "built",
    timestamp: MICRO_FROZEN_NOW, distribution: "permuted-hundred-cycle-hot-ledger.v1",
    writeBoundary: "appendReceipt", readBoundary: "snapshot-filter-ledger-serialize" });
}

export interface LoadVerification {
  expectedReceipts: number;
  observedReceipts: number;
  missing: number;
  unexpected: number;
  duplicates: number;
  altered: number;
  validChains: boolean;
  ledgerCounts: Record<string, number>;
  complete: boolean;
}

/** Reopen proof binds every expected row, payload and ledger, not just an aggregate count. */
export function verifyLoadReceipts(receipts: ToolCallReceipt[], configuration: StoreLoadConfiguration): LoadVerification {
  const expected = new Map<string, ToolCallReceipt>();
  for (let index = 0; index < configuration.seedReceipts; index++) {
    const row = loadReceipt(configuration, -1, index); expected.set(row.id, row);
  }
  for (let writer = 0; writer < configuration.writers; writer++) {
    for (let index = 0; index < configuration.operationsPerWriter; index++) {
      const row = loadReceipt(configuration, writer, index); expected.set(row.id, row);
    }
  }
  const observed = new Set<string>();
  const ledgers = new Map<string, ToolCallReceipt[]>();
  let unexpected = 0, duplicates = 0, altered = 0;
  for (const receipt of receipts) {
    if (observed.has(receipt.id)) duplicates++;
    observed.add(receipt.id);
    const original = expected.get(receipt.id);
    if (!original) unexpected++;
    else {
      const { receiptHash: ignoredOriginalHash, ...originalBody } = original;
      const { receiptHash: ignoredHash, sequence: ignoredSequence, previousReceiptHash: ignoredPrevious, ...body } = receipt;
      void ignoredOriginalHash; void ignoredHash; void ignoredSequence; void ignoredPrevious;
      if (sha256(body) !== sha256(originalBody)) altered++;
    }
    const key = JSON.stringify([receipt.workspaceId, receipt.projectId ?? null, receipt.actorId, receipt.sessionId ?? null]);
    const ledger = ledgers.get(key) ?? [];
    ledger.push(receipt); ledgers.set(key, ledger);
  }
  const validChains = [...ledgers.values()].every(ledger => {
    let previous: string | undefined;
    return ledger.sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0)).every((receipt, index) => {
      const { receiptHash, ...body } = receipt;
      const valid = receipt.sequence === index + 1 && receipt.previousReceiptHash === previous && hashReceipt(body) === receiptHash;
      previous = receiptHash;
      return valid;
    });
  });
  const missing = [...expected.keys()].filter(id => !observed.has(id)).length;
  const ledgerCounts = Object.fromEntries([...ledgers.values()].map(rows => [rows[0]!.sessionId!, rows.length]));
  const complete = receipts.length === expected.size && missing === 0 && unexpected === 0 && duplicates === 0 && altered === 0 && validChains;
  return { expectedReceipts: expected.size, observedReceipts: receipts.length, missing, unexpected, duplicates, altered, validChains, ledgerCounts, complete };
}
