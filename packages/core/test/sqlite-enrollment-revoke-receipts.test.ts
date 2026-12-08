import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashClaimCode, hashSecret, type AgentEnrollmentResult } from "../src/agent-enrollment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { ToolCallReceipt } from "../src/types.js";

// Issue #307: revoking a still-provisional enrollment retires its holding-pen workspace and
// cascades every row parented to it out of the canonical dataset. On a SQLite store the receipt
// and approval tables are WORM projections that cannot follow that cascade, so the canonical
// state and the projection disagreed and every later write (and every later open) was refused.

const TOKEN = ["sat", "FAKE_TEST_TOKEN_sqlite_revoke_xxxxxxxx"].join("_");
const OTHER_TOKEN = ["sat", "FAKE_TEST_TOKEN_sqlite_bystander_xxxxx"].join("_");

describe("SqliteHubStore pre-claim enrollment revoke", () => {
  let directory: string;
  let databasePath: string;
  const stores: SqliteHubStore[] = [];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "serai-sqlite-revoke-"));
    databasePath = join(directory, "hub.sqlite");
  });

  afterEach(() => {
    for (const store of stores.splice(0)) {
      try {
        store.close();
      } catch {
        // A test may close a store before reopening the same file.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });

  function open(): SqliteHubStore {
    const store = new SqliteHubStore(createEmptyDataset(), databasePath);
    stores.push(store);
    return store;
  }

  async function enroll(store: SqliteHubStore, token: string, code: string): Promise<AgentEnrollmentResult> {
    return store.enrollAgent({
      surface: "codex",
      label: "Codex",
      displayName: "Codex",
      tokenHash: hashSecret(token),
      tokenPreview: "sat_…test",
      claimCodeHash: hashClaimCode(code),
      claimCodePreview: `…${code.slice(-4)}`,
      now: "2026-10-01T00:00:00.000Z"
    });
  }

  function penReceipt(enrolled: AgentEnrollmentResult, index: number): ToolCallReceipt {
    return createReceipt({
      workspaceId: enrolled.provisionalWorkspaceId,
      projectId: enrolled.provisionalProjectId,
      actorId: enrolled.agentId,
      toolName: `hub.revoke_probe_${index}`,
      riskLevel: "read",
      status: "executed",
      input: { index }
    });
  }

  async function revoke(store: SqliteHubStore, enrolled: AgentEnrollmentResult, token = TOKEN) {
    return store.revokeAgentEnrollment({
      enrollmentId: enrolled.enrollment.id,
      token,
      tokenHash: hashSecret(token),
      now: "2026-10-01T01:00:00.000Z"
    });
  }

  function receiptRows(): Array<{ id: string; sequence: number }> {
    const database = openSqliteDatabase(databasePath);
    try {
      return database.prepare("SELECT id, sequence FROM tool_call_receipts ORDER BY rowid").all() as Array<{
        id: string;
        sequence: number;
      }>;
    } finally {
      database.close();
    }
  }

  it("revokes a pen that never wrote a receipt and stays writable and reopenable", async () => {
    const store = open();
    const enrolled = await enroll(store, TOKEN, "SERAI-AB23-CD45-EF67");

    const revoked = await revoke(store, enrolled);

    expect(revoked.status).toBe("revoked");
    expect(revoked.provisionalWorkspaceId).toBeUndefined();
    expect(store.snapshot().workspaces.map((workspace) => workspace.id)).not.toContain(enrolled.provisionalWorkspaceId);
    expect(store.snapshot().receipts).toEqual([]);
    const audit = store.appendReceipt(penReceipt(enrolled, 1));
    expect(audit.sequence).toBe(1);
    store.close();
    expect(open().snapshot().receipts.map((receipt) => receipt.id)).toEqual([audit.id]);
  });

  it("keeps the pen's receipts when the pen is retired, so the next write is accepted", async () => {
    const store = open();
    const enrolled = await enroll(store, TOKEN, "SERAI-AB23-CD45-EF67");
    const first = store.appendReceipt(penReceipt(enrolled, 1));
    const second = store.appendReceipt(penReceipt(enrolled, 2));

    const revoked = await revoke(store, enrolled);

    expect(revoked.status).toBe("revoked");
    const after = store.snapshot();
    // The pen itself is still retired: only the audit trail outlives it.
    expect(after.workspaces.map((workspace) => workspace.id)).not.toContain(enrolled.provisionalWorkspaceId);
    expect(after.projects.map((project) => project.id)).not.toContain(enrolled.provisionalProjectId);
    expect(after.actors.map((actor) => actor.id)).not.toContain(enrolled.agentId);
    expect(after.receipts.map((receipt) => receipt.id)).toEqual([first.id, second.id]);
    expect(after.receipts).toEqual([first, second]);

    // This is the write `hub disconnect --purge` makes right after the revoke.
    const audit = store.appendReceipt(penReceipt(enrolled, 3));
    expect(audit.sequence).toBe(3);
    expect(audit.previousReceiptHash).toBe(second.receiptHash);
    expect(receiptRows()).toEqual([
      { id: first.id, sequence: 1 },
      { id: second.id, sequence: 2 },
      { id: audit.id, sequence: 3 }
    ]);
  });

  it("reopens a store whose journal already holds a pre-claim revoke after receipts", async () => {
    const store = open();
    const enrolled = await enroll(store, TOKEN, "SERAI-AB23-CD45-EF67");
    const first = store.appendReceipt(penReceipt(enrolled, 1));
    await revoke(store, enrolled);
    store.close();

    // The revoke itself always committed; the old failure was the next open or write. A store
    // left in that state by the defect has exactly these bytes, so this is also its recovery.
    const reopened = open();

    expect(reopened.snapshot().receipts).toEqual([first]);
    expect(reopened.snapshot().agentEnrollments.find((item) => item.id === enrolled.enrollment.id)).toMatchObject({
      status: "revoked",
      revokedAt: "2026-10-01T01:00:00.000Z"
    });
    expect(reopened.appendReceipt(penReceipt(enrolled, 2)).sequence).toBe(2);
  });

  it("keeps the pen's approvals and their request receipts in step with the projection", async () => {
    const store = open();
    const enrolled = await enroll(store, TOKEN, "SERAI-AB23-CD45-EF67");
    const plan = store.requestApproval({
      workspaceId: enrolled.provisionalWorkspaceId,
      projectId: enrolled.provisionalProjectId,
      actorId: enrolled.agentId,
      toolName: "hub.revoke_probe_gated",
      reason: "approval requested before the pen was retired",
      riskLevel: "write",
      input: { gated: true }
    });

    await revoke(store, enrolled);

    expect(store.snapshot().approvals.map((approval) => approval.id)).toEqual([plan.approval.id]);
    expect(store.snapshot().receipts.map((receipt) => receipt.id)).toEqual([plan.receipt.id]);
    expect(store.appendReceipt(penReceipt(enrolled, 1)).sequence).toBeGreaterThan(0);
    store.close();
    const reopened = open();
    expect(reopened.snapshot().approvals.map((approval) => approval.id)).toEqual([plan.approval.id]);
    expect(reopened.snapshot().approvals[0]?.status).toBe("pending");
  });

  it("lets a second open handle on the same file catch up across the revoke", async () => {
    const writer = open();
    const enrolled = await enroll(writer, TOKEN, "SERAI-AB23-CD45-EF67");
    const first = writer.appendReceipt(penReceipt(enrolled, 1));
    const reader = open();
    expect(reader.snapshot().receipts).toEqual([first]);

    await revoke(writer, enrolled);

    reader.syncFromDisk();
    expect(reader.snapshot().receipts).toEqual([first]);
    expect(reader.snapshot().workspaces.map((workspace) => workspace.id)).not.toContain(enrolled.provisionalWorkspaceId);
    const fromReader = reader.appendReceipt(penReceipt(enrolled, 2));
    expect(fromReader.sequence).toBe(2);
    writer.syncFromDisk();
    expect(writer.snapshot().receipts.map((receipt) => receipt.id)).toEqual([first.id, fromReader.id]);
  });

  it("refuses the revoke while another connection holds the write lock, then succeeds once it is released", async () => {
    const writer = open();
    const enrolled = await enroll(writer, TOKEN, "SERAI-AB23-CD45-EF67");
    const first = writer.appendReceipt(penReceipt(enrolled, 1));
    writer.close();
    const store = new SqliteHubStore(createEmptyDataset(), databasePath, { busyTimeoutMs: 50 });
    stores.push(store);
    const before = store.snapshot();
    const holder = openSqliteDatabase(databasePath);
    try {
      holder.exec("BEGIN IMMEDIATE");
      await expect(revoke(store, enrolled)).rejects.toThrow(/database is locked/);
      // A refused revoke is all-or-nothing: the pen and its receipts are still there.
      expect(store.snapshot()).toEqual(before);
      holder.exec("ROLLBACK");
    } finally {
      holder.close();
    }

    expect((await revoke(store, enrolled)).status).toBe("revoked");
    expect(store.snapshot().receipts).toEqual([first]);
    expect(store.appendReceipt(penReceipt(enrolled, 2)).sequence).toBe(2);
  });

  it("leaves another enrollment's pen and receipts untouched", async () => {
    const store = open();
    const enrolled = await enroll(store, TOKEN, "SERAI-AB23-CD45-EF67");
    const bystander = await enroll(store, OTHER_TOKEN, "SERAI-GH23-JK45-MN67");
    const mine = store.appendReceipt(penReceipt(enrolled, 1));
    const theirs = store.appendReceipt(penReceipt(bystander, 1));

    await revoke(store, enrolled);

    const after = store.snapshot();
    expect(after.workspaces.map((workspace) => workspace.id)).toContain(bystander.provisionalWorkspaceId);
    expect(after.receipts.map((receipt) => receipt.id)).toEqual([mine.id, theirs.id]);
    expect(after.agentEnrollments.find((item) => item.id === bystander.enrollment.id)?.status).toBe("pending");
  });

  it.each([
    ["a wrong token", { token: OTHER_TOKEN, tokenHash: hashSecret(OTHER_TOKEN) }],
    ["no proof of ownership", {}]
  ])("refuses a revoke with %s and changes nothing", async (_label, proof) => {
    const store = open();
    const enrolled = await enroll(store, TOKEN, "SERAI-AB23-CD45-EF67");
    const first = store.appendReceipt(penReceipt(enrolled, 1));
    const before = store.snapshot();

    await expect(
      store.revokeAgentEnrollment({ enrollmentId: enrolled.enrollment.id, ...proof })
    ).rejects.toThrow(/^You are not authorized to revoke this agent\.$/);

    expect(store.snapshot()).toEqual(before);
    expect(store.snapshot().receipts).toEqual([first]);
    expect(store.appendReceipt(penReceipt(enrolled, 2)).sequence).toBe(2);
  });

  it("refuses an unknown enrollment id", async () => {
    const store = open();
    await expect(
      store.revokeAgentEnrollment({ enrollmentId: "00000000-0000-4000-8000-00000000dead", tokenHash: hashSecret(TOKEN) })
    ).rejects.toThrow(/^Enrollment not found\.$/);
  });

  it.each([
    ["DELETE", "DELETE FROM tool_call_receipts", /tool_call_receipts are WORM and cannot be deleted/],
    ["UPDATE", "UPDATE tool_call_receipts SET status = 'failed'", /tool_call_receipts are WORM and cannot be updated/],
    ["journal DELETE", "DELETE FROM store_events", /store_events are append-only and cannot be deleted/]
  ])("still refuses a direct %s after the pen is retired", async (_label, statement, message) => {
    const store = open();
    const enrolled = await enroll(store, TOKEN, "SERAI-AB23-CD45-EF67");
    const first = store.appendReceipt(penReceipt(enrolled, 1));
    await revoke(store, enrolled);
    store.close();

    const database = openSqliteDatabase(databasePath);
    try {
      expect(() => database.exec(statement)).toThrow(message);
    } finally {
      database.close();
    }
    expect(receiptRows()).toEqual([{ id: first.id, sequence: 1 }]);
    expect(open().snapshot().receipts).toEqual([first]);
  });

  describe("claim re-home (same projection, not fixed here)", () => {
    // TODO(suite-author): possible source bug — claimAgentInDataset re-homes the pen's receipts by
    // rewriting their workspaceId/projectId in the canonical dataset. The SQLite receipt table is
    // WORM, so the projection keeps the pen's ids, and the full parity check refuses the next open
    // ("diverges from canonical state"). Unlike the revoke above there is no fix that leaves both
    // guarantees alone: either the projection learns a re-home UPDATE (as the Postgres WORM guard
    // allows for exactly this case) or SQLite receipts stay in the retired pen. Operator decision.
    it.todo("reopens a SQLite store after a claim re-homed receipts written in the pen");

    it("currently accepts the claim in-process and refuses the next open of the file", async () => {
      const seed = createDemoDataset();
      seed.receipts = [];
      seed.approvals = [];
      const store = new SqliteHubStore(seed, databasePath);
      stores.push(store);
      const enrolled = await enroll(store, TOKEN, "SERAI-AB23-CD45-EF67");
      const first = store.appendReceipt(penReceipt(enrolled, 1));
      const target = store.snapshot().workspaces.find((workspace) => workspace.id !== enrolled.provisionalWorkspaceId);
      expect(target, "the demo dataset must carry a workspace to claim into").toBeDefined();

      const claimed = await store.claimAgent({
        claimCodeHash: hashClaimCode("SERAI-AB23-CD45-EF67"),
        targetWorkspaceId: target!.id,
        callerId: target!.ownerId,
        now: "2026-10-01T00:05:00.000Z"
      });

      expect(claimed.rehomed.receipts).toBe(1);
      expect(store.snapshot().receipts.find((receipt) => receipt.id === first.id)?.workspaceId).toBe(target!.id);
      store.close();
      expect(() => new SqliteHubStore(seed, databasePath)).toThrow(
        /^SQLite receipt projection [0-9a-f-]{36} diverges from canonical state\.$/
      );
    });
  });
});
