import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import { flushGardenerReceiptOrRollback } from "../lib/dao/workspaces";

// F-WEB-GARDENER-SETTINGS-WRITE-BEFORE-RECEIPT-001: the gardener settings row is committed before
// its audit receipt is flushed. If the flush fails, the change must not survive un-receipted — the
// settings write is rolled back. This exercises that compensation path directly (the DAO's auth
// stack makes the full end-to-end path hard to reach; the invariant lives in this helper).
describe("flushGardenerReceiptOrRollback", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("commits with no rollback when the receipt flush succeeds", async () => {
    const rollbackSettings = vi.fn(async () => undefined);
    const result = await flushGardenerReceiptOrRollback({
      flush: async () => undefined,
      rollbackSettings
    });

    expect(result).toEqual({ ok: true });
    expect(rollbackSettings).not.toHaveBeenCalled();
  });

  it("rolls the settings write back when the receipt flush fails", async () => {
    const rollbackSettings = vi.fn(async () => undefined);
    const result = await flushGardenerReceiptOrRollback({
      flush: async () => {
        throw new Error("dogfood store write failed");
      },
      rollbackSettings
    });

    // The compensating rollback ran, and the caller gets an error (not a false success) — so no
    // settings change is left without a durable receipt.
    expect(rollbackSettings).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(503);
      expect(result.message).toMatch(/no changes were applied/i);
    }
  });

  it("reports a distinct error when the rollback itself fails (both writes lost)", async () => {
    const result = await flushGardenerReceiptOrRollback({
      flush: async () => {
        throw new Error("flush failed");
      },
      rollbackSettings: async () => {
        throw new Error("rollback update rejected");
      }
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(503);
      expect(result.message).toMatch(/rolling it back also failed/i);
    }
  });
});
