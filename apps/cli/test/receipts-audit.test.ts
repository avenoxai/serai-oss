import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, createReceipt, InMemoryHubStore, type ToolCallReceipt } from "@serai/core";
import { handleReceiptsListCommand } from "../src/handlers/scratchpad.js";
import {
  buildReceiptAuditResult,
  ensureReceiptAuditTargetLoaded,
  filterReceiptAuditRows,
  parseReceiptWhen,
  renderReceiptAuditStory,
  type ReceiptAuditFilters
} from "../src/receipts-audit.js";

const NOW_ISO = "2026-07-16T12:00:00.000Z";
const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";

function auditReceipt(input: {
  id: string;
  actorId: string;
  toolName: string;
  at: string;
  sessionId?: string;
  runId?: string;
  sequence: number;
}): ToolCallReceipt {
  const receipt = createReceipt({
    id: input.id,
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: input.actorId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    toolName: input.toolName,
    riskLevel: input.toolName.includes("push") ? "write" : "read",
    status: "executed",
    sequence: input.sequence,
    input: { fixture: input.id },
    safeSummary: { resultDigest: `completed ${input.id}` },
    ...(input.runId ? { metadata: { runId: input.runId } } : {})
  });
  receipt.startedAt = input.at;
  receipt.completedAt = input.at;
  return receipt;
}

function fixtureDataset() {
  const dataset = createDemoDataset();
  dataset.receipts = [
    auditReceipt({ id: "receipt-early", actorId: "agent_alpha", toolName: "github.open_issue", at: "2026-07-16T08:00:00.000Z", sequence: 1 }),
    auditReceipt({ id: "receipt-boundary-beta", actorId: "agent_beta", toolName: "github.create_issue", at: "2026-07-16T10:00:00.000Z", sequence: 2 }),
    auditReceipt({ id: "receipt-boundary-alpha", actorId: "agent_alpha", toolName: "github.push_branch", at: "2026-07-16T10:00:00.000Z", sessionId: "session-alpha", sequence: 3 }),
    auditReceipt({ id: "receipt-session-later", actorId: "agent_alpha", toolName: "slack.post_message", at: "2026-07-16T11:00:00.000Z", sessionId: "session-alpha", sequence: 4 }),
    auditReceipt({ id: "receipt-run-latest", actorId: "agent_alpha", toolName: "github.add_comment", at: "2026-07-16T11:30:00.000Z", runId: "run-audit", sequence: 5 })
  ];
  return dataset;
}

describe("receipt audit filters", () => {
  const cases: Array<[string, ReceiptAuditFilters, string[]]> = [
    ["actor exact match", { actor: "agent_alpha" }, ["receipt-early", "receipt-boundary-alpha", "receipt-session-later", "receipt-run-latest"]],
    ["receipt id exact match", { receiptId: "receipt-boundary-alpha" }, ["receipt-boundary-alpha"]],
    ["inclusive since boundary", { since: "2h" }, ["receipt-boundary-beta", "receipt-boundary-alpha", "receipt-session-later", "receipt-run-latest"]],
    ["inclusive until boundary", { until: "2h" }, ["receipt-early", "receipt-boundary-beta", "receipt-boundary-alpha"]],
    ["tool prefix", { tool: "github." }, ["receipt-early", "receipt-boundary-beta", "receipt-boundary-alpha", "receipt-run-latest"]],
    ["combined actor, since, and tool", { actor: "agent_alpha", since: "2h", tool: "github." }, ["receipt-boundary-alpha", "receipt-run-latest"]]
  ];

  it.each(cases)("applies %s", (_label, filters, expectedIds) => {
    const actual = filterReceiptAuditRows(fixtureDataset().receipts, filters, new Date(NOW_ISO));
    expect(actual.map((receipt) => receipt.id)).toEqual(expectedIds);
  });
});

describe("parseReceiptWhen", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_ISO));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["24h", "2026-07-15T12:00:00.000Z"],
    ["7d", "2026-07-09T12:00:00.000Z"],
    ["90m", "2026-07-16T10:30:00.000Z"],
    ["2026-07-16T10:00:00Z", "2026-07-16T10:00:00.000Z"]
  ])("parses %s against the supplied clock", (value, expected) => {
    expect(new Date(parseReceiptWhen(value, new Date())).toISOString()).toBe(expected);
  });

  it.each(["yesterday", "1w", "1.5h", "", "2026-07-16 10:00:00"])(
    "rejects malformed boundary %j with the stable recovery hint",
    (value) => {
      expect(() => parseReceiptWhen(value, new Date())).toThrow(
        /Invalid receipt time .*: expected ISO-8601 timestamp or relative duration like 24h, 7d, or 90m\./
      );
    }
  );
});

describe("receipt audit envelope and story", () => {
  it("loads an exact durable receipt target before filtering the bounded snapshot", async () => {
    const receipt = fixtureDataset().receipts[0]!;
    const ensureScopedReceiptLoadedById = vi.fn(async () => receipt);
    const ensureReceiptsLoaded = vi.fn(async () => []);
    const loader = { ensureScopedReceiptLoadedById, ensureReceiptsLoaded };

    await expect(ensureReceiptAuditTargetLoaded(
      loader,
      { receiptId: "  receipt-old  " },
      { workspaceId: WORKSPACE, projectId: PROJECT, actorId: "agent_alpha" }
    )).resolves.toEqual({ receiptId: "receipt-old", receipt });

    expect(ensureScopedReceiptLoadedById).toHaveBeenCalledWith({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_alpha",
      receiptId: "receipt-old"
    });
    expect(ensureReceiptsLoaded).not.toHaveBeenCalled();
    await expect(ensureReceiptAuditTargetLoaded(
      { ensureScopedReceiptLoadedById },
      { receiptId: "  " },
      { workspaceId: WORKSPACE, projectId: PROJECT, actorId: "agent_alpha" }
    )).rejects.toThrow(/requires a non-empty receipt id/i);
  });

  it("does not fall back to a hydrated foreign-actor receipt when scoped lookup finds nothing", () => {
    const dataset = fixtureDataset();
    const foreign = dataset.receipts[0]!;
    const result = buildReceiptAuditResult({
      argv: ["receipts", "--receiptId", foreign.id],
      flags: { receiptId: foreign.id },
      dataset,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      defaultReceipts: [foreign],
      exactReceiptTarget: { receiptId: foreign.id },
      now: new Date(NOW_ISO),
      json: true
    });

    expect(result.receipts).toEqual([]);
  });

  it("returns an honest empty story without treating no matches as an error", () => {
    const dataset = fixtureDataset();
    const store = new InMemoryHubStore(dataset);
    const base = handleReceiptsListCommand({
      argv: ["receipts", "--actor", "agent_missing"],
      flags: { actor: "agent_missing", limit: 16 },
      runtimeStore: store,
      workspaceId: WORKSPACE,
      projectId: PROJECT
    });
    const result = buildReceiptAuditResult({
      argv: ["receipts", "--actor", "agent_missing"],
      flags: { actor: "agent_missing", limit: 16 },
      dataset,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      defaultReceipts: base.receipts,
      now: new Date(NOW_ISO),
      json: false
    });

    expect(result.receipts).toEqual([]);
    expect(result.humanLines?.join("\n")).toMatch(/no receipts matched/i);
  });

  it("keeps the default no-filter receipt projection unchanged and adds only envelope metadata", () => {
    const dataset = fixtureDataset();
    const store = new InMemoryHubStore(dataset);
    const base = handleReceiptsListCommand({
      argv: ["receipts"],
      flags: { limit: 16 },
      runtimeStore: store,
      workspaceId: WORKSPACE,
      projectId: PROJECT
    });
    const result = buildReceiptAuditResult({
      argv: ["receipts"],
      flags: { limit: 16 },
      dataset,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      defaultReceipts: base.receipts,
      now: new Date(NOW_ISO),
      json: true
    });

    expect(Object.keys(result).sort()).toEqual(["filters", "receipts", "windowBounded"]);
    expect(result.receipts).toEqual(base.receipts);
    expect(result.receipts[0]).toEqual(base.receipts[0]);
    expect(result.filters).toEqual({});
  });

  it("echoes JSON filters and marks a locally bounded result honestly", () => {
    const dataset = fixtureDataset();
    const result = buildReceiptAuditResult({
      argv: ["receipts", "--tool", "github.", "--limit", "1"],
      flags: { tool: "github.", limit: 1 },
      dataset,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      defaultReceipts: [],
      now: new Date(NOW_ISO),
      json: true
    });

    expect(result.filters).toEqual({ tool: "github." });
    expect(result.receipts).toHaveLength(1);
    expect(result.windowBounded).toBe(true);
    expect(result).not.toHaveProperty("humanLines");
  });

  it("returns only the exact receipt requested by id", () => {
    const dataset = fixtureDataset();
    const exact = dataset.receipts.find((receipt) => receipt.id === "receipt-boundary-alpha")!;
    const result = buildReceiptAuditResult({
      argv: ["receipts", "--receiptId", "receipt-boundary-alpha"],
      flags: { receiptId: "receipt-boundary-alpha" },
      dataset,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      defaultReceipts: [],
      exactReceiptTarget: { receiptId: exact.id, receipt: exact },
      now: new Date(NOW_ISO),
      json: true
    });

    expect(result.filters).toEqual({ receiptId: "receipt-boundary-alpha" });
    expect(result.receipts.map((receipt) => receipt.id)).toEqual(["receipt-boundary-alpha"]);
  });

  it("renders oldest-to-newest lines, groups consecutive session rows, and discloses hydration bounds", () => {
    const receipts = fixtureDataset().receipts.slice(2).reverse();
    const lines = renderReceiptAuditStory(receipts, { hydrationWindowed: true, matchingCount: receipts.length });
    const story = lines.join("\n");

    expect(lines[0]).toMatch(/older rows not loaded/);
    expect(story.indexOf("github.push_branch")).toBeLessThan(story.indexOf("slack.post_message"));
    expect(story.indexOf("slack.post_message")).toBeLessThan(story.indexOf("github.add_comment"));
    expect(lines.filter((line) => line === "[session session-alpha]")).toHaveLength(1);
    expect(lines.some((line) => line === "")).toBe(true);
    expect(story).toContain("2026-07-16T10:00:00.000Z");
  });

  it("attributes negative limit refusal to the receipts command instead of scratchpad list", () => {
    const dataset = fixtureDataset();
    expect(() =>
      handleReceiptsListCommand({
        argv: ["receipts", "--limit", "-1"],
        flags: { limit: "-1" },
        runtimeStore: new InMemoryHubStore(dataset),
        workspaceId: WORKSPACE,
        projectId: PROJECT
      })
    ).toThrow("receipts --limit must be a non-negative integer.");
  });
});
