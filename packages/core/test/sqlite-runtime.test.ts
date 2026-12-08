import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createReceipt } from "../src/receipt.js";
import {
  createEmptyDataset,
  createRuntimeStore,
  SqliteHubStore
} from "../src/store.js";

const ENV_KEYS = [
  "SERAI_STORE_MODE",
  "SERAI_STORE_PATH",
  "SERAI_RUNTIME_MODE",
  "NODE_ENV",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY"
] as const;

describe("SQLite runtime store selection", () => {
  let directory: string;
  let previous: Partial<Record<(typeof ENV_KEYS)[number], string>>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "serai-sqlite-runtime-"));
    previous = {};
    for (const key of ENV_KEYS) {
      if (process.env[key] !== undefined) previous[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(directory, { recursive: true, force: true });
  });

  it("requires an explicit path for sqlite mode", () => {
    process.env.SERAI_STORE_MODE = "sqlite";
    expect(() => createRuntimeStore(createEmptyDataset())).toThrow(
      /SERAI_STORE_MODE=sqlite requires SERAI_STORE_PATH/
    );
  });

  it("selects SQLite explicitly even when Supabase credentials are present", () => {
    const databasePath = join(directory, "serai.sqlite");
    process.env.SERAI_STORE_MODE = "sqlite";
    process.env.SERAI_STORE_PATH = databasePath;
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";

    // Runtime factories fail closed on a missing database file; first-run
    // bootstrap must be explicit (see the fail-closed test below).
    expect(() => createRuntimeStore(createEmptyDataset())).toThrow(
      /does not exist.*fail-closed.*SERAI_SQLITE_CREATE_IF_MISSING=1(?![\s\S]*JSONL migration)/s
    );
    process.env.SERAI_SQLITE_CREATE_IF_MISSING = "1";

    const store = createRuntimeStore(createEmptyDataset());
    expect(store).toBeInstanceOf(SqliteHubStore);
    expect(store.capabilities).toEqual({
      backendKind: "sqlite",
      approvalReservationAtomicity: "local-file-linearizable",
      workflowClaimAtomicity: "local-file-linearizable",
      triggerDispatchAtomicity: "local-file-linearizable"
    });

    const appended = store.appendReceipt(createReceipt({
      id: "40000000-0000-4000-8000-000000000001",
      workspaceId: "ws-runtime",
      actorId: "actor-runtime",
      toolName: "hub.sqlite_runtime_probe",
      riskLevel: "write",
      status: "executed",
      input: { probe: true }
    }));
    (store as SqliteHubStore).close();

    delete process.env.SERAI_SQLITE_CREATE_IF_MISSING; // dosya artık mevcut — fail-closed açılış bayraksız çalışmalı
    const reopened = createRuntimeStore(createEmptyDataset());
    try {
      expect(reopened.snapshot().receipts.map((receipt) => receipt.id)).toContain(appended.id);
    } finally {
      (reopened as SqliteHubStore).close();
    }
  });
});
