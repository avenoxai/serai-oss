import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hashClaimCode, hashSecret } from "../src/agent-enrollment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import {
  finalizeHostExecution,
  invokeToolThroughHub,
  registerMcpConnectionAdapter,
  showHostExecutionTicket
} from "../src/index.js";
import type { ApprovalRequest, McpConnection, ToolCatalogEntry } from "../src/index.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_sqlite_hardening"
};

function transportDataset() {
  const dataset = createDemoDataset();
  const connection: McpConnection = {
    id: "mcp_sqlite_hardening",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    ownerId: "user_avenox",
    scope: "project",
    name: "sqlite-hardening",
    transport: "http",
    endpoint: "https://mcp.example.test",
    enabled: true,
    createdAt: "2026-07-13T00:00:00.000Z"
  };
  const tool: ToolCatalogEntry = {
    id: "tool_sqlite_hardening",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    connectionId: connection.id,
    provider: "mcp",
    providerToolSlug: "echo.host",
    name: "transport.echo",
    namespace: "transport",
    description: "Host transport fixture on SQLite.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { type: "object" },
    executorBackend: "local-mcp",
    status: "active"
  };
  dataset.mcpConnections.push(connection);
  dataset.tools.push(tool);
  return dataset;
}

function plainReceipt(id: string, overrides: Record<string, unknown> = {}) {
  return createReceipt({
    id,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    toolName: "hub.hardening_probe",
    riskLevel: "write",
    status: "executed",
    input: { probe: true },
    ...overrides
  });
}

function approvedApproval(id: string, decisionReceiptId?: string): ApprovalRequest {
  return {
    id,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    toolName: "hub.hardening_gate",
    reason: "hardening fixture",
    riskLevel: "write",
    status: "approved",
    requestedAt: "2026-07-13T00:00:00.000Z",
    decidedBy: scope.actorId,
    decidedAt: "2026-07-13T00:00:01.000Z",
    decisionReason: "fixture decision",
    decisionReceiptId
  };
}

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "serai-sqlite-hardening-"));
});

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
  rmSync(directory, { recursive: true, force: true });
});

describe("SQLite hardening (H1-H4 review findings)", () => {
  it("H1: rejects a receipt with an unknown approvalId fail-closed and stays reopenable", () => {
    const databasePath = join(directory, "h1.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), databasePath);
    const danglingApproval = randomUUID();
    const receiptId = randomUUID();

    expect(() =>
      store.appendReceipt(plainReceipt(receiptId, { approvalId: danglingApproval }))
    ).toThrow(/unknown approval/);
    store.close();

    // The rejected write must not have committed anything: the store reopens
    // cleanly (the original bug bricked every subsequent open) and the receipt
    // is absent from both projection and canonical replay.
    const reopened = new SqliteHubStore(createDemoDataset(), databasePath);
    expect(reopened.snapshot().receipts.some((receipt) => receipt.id === receiptId)).toBe(false);
    reopened.close();
  });

  it("H4: an interleaved journaled write no longer erases a fresh enrollment", async () => {
    const databasePath = join(directory, "h4.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), databasePath);
    const tokenHash = hashSecret("sat_hardening_race");

    // Do NOT await before issuing the interleaving write: the original defect
    // lost the enrollment whenever any journaled write ran in the await window
    // between the dataset mutation and its journal append.
    const pending = store.enrollAgent({
      surface: "codex",
      label: "Racer",
      displayName: "Racer",
      tokenHash,
      tokenPreview: "sat_…race",
      claimCodeHash: hashClaimCode("SERAI-RACE-RACE-RACE"),
      claimCodePreview: "…RACE",
      now: "2026-07-13T01:00:00.000Z"
    });
    store.appendReceipt(plainReceipt(randomUUID()));
    const result = await pending;
    expect(result.enrollment.id).toBeTruthy();
    expect(store.snapshot().agentEnrollments.some((item) => item.id === result.enrollment.id)).toBe(true);
    store.close();

    const reopened = new SqliteHubStore(createDemoDataset(), databasePath);
    expect(
      reopened.snapshot().agentEnrollments.some((item) => item.id === result.enrollment.id)
    ).toBe(true);
    const resolved = await reopened.resolveAgentEnrollment(tokenHash);
    expect(resolved?.enrollmentId).toBe(result.enrollment.id);
    reopened.close();
  });

  it("H2: issues, shows and finalizes a host execution ticket end-to-end on SQLite", async () => {
    const databasePath = join(directory, "h2.sqlite");
    const store = new SqliteHubStore(transportDataset(), databasePath);

    const offered = await invokeToolThroughHub({
      store,
      ...scope,
      toolName: "transport.echo",
      toolInput: { message: "host me" },
      hostTransport: "offer",
      enrichment: false
    });
    const ticket = offered.hostExecutionTicket;
    expect(ticket).toBeTruthy();

    expect(showHostExecutionTicket({ store, ...scope, ticketId: ticket!.ticketId }).status).toBe("pending");

    const finalized = await finalizeHostExecution({
      store,
      ...scope,
      ticketId: ticket!.ticketId,
      output: { ok: true },
      durationMs: 12
    });
    expect(finalized.status).toBe("finalized");
    expect(showHostExecutionTicket({ store, ...scope, ticketId: ticket!.ticketId }).status).toBe("consumed");

    const second = await finalizeHostExecution({
      store,
      ...scope,
      ticketId: ticket!.ticketId,
      output: { ok: true },
      durationMs: 1
    });
    expect(second.status).toBe("rejected");
    store.close();

    // Consumption must be durable across a real reopen of the same file.
    const reopened = new SqliteHubStore(transportDataset(), databasePath);
    expect(
      showHostExecutionTicket({ store: reopened, ...scope, ticketId: ticket!.ticketId }).status
    ).toBe("consumed");
    reopened.close();
  });

  it("H2: one receipt may consume two approvals (ticket + original gate contract parity)", () => {
    const databasePath = join(directory, "h2-double.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), databasePath);
    const receiptId = randomUUID();
    const ticketApprovalId = randomUUID();
    const gateApprovalId = randomUUID();

    store.appendApproval(approvedApproval(ticketApprovalId));
    store.appendApproval(approvedApproval(gateApprovalId));
    store.appendReceipt(plainReceipt(receiptId));

    expect(store.consumeApproval(ticketApprovalId, receiptId)).toBeTruthy();
    expect(store.consumeApproval(gateApprovalId, receiptId)).toBeTruthy();

    // Consume-once per approval is still enforced with a different receipt.
    const otherReceiptId = randomUUID();
    store.appendReceipt(plainReceipt(otherReceiptId));
    expect(store.consumeApproval(ticketApprovalId, otherReceiptId)).toBeUndefined();
    store.close();

    const reopened = new SqliteHubStore(createDemoDataset(), databasePath);
    const approvals = reopened.snapshot().approvals;
    expect(approvals.find((item) => item.id === ticketApprovalId)?.consumedReceiptId).toBe(receiptId);
    expect(approvals.find((item) => item.id === gateApprovalId)?.consumedReceiptId).toBe(receiptId);
    reopened.close();
  });
});
