import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  buildHarnessRunReportInstruction,
  createHarnessRunReport,
  harnessRunReportSchemaVersion,
  ingestHarnessRunReportOnStore,
  parseHarnessRunReport
} from "../src/harness-run.js";
import { createDemoDataset } from "../src/fixtures.js";
import { deterministicUuid } from "../src/ids.js";
import { InMemoryHubStore } from "../src/store.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { MirrorSnapshotStore } from "../src/store/mirror.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { HubDataset, WorkflowLiveItem } from "../src/types.js";

describe("harness run reports", () => {
  it("creates a safe structured report for an external agent run", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-22T12:00:00.000Z"));
    const report = createHarnessRunReport({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_1",
      task: "ship the phase",
      status: "succeeded",
      summary: "Phase shipped.",
      receiptIds: ["receipt_1"],
      changedFiles: ["packages/core/src/harness-run.ts"],
      checks: [{ command: "pnpm test", status: "passed", durationMs: 1200.4, summary: "green" }],
      warnings: ["none"],
      nextActions: ["run full build"],
      safeOutput: {
        phase: "harness-run",
        token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
        headers: { authorization: "Bearer secret" }
      }
    });
    vi.useRealTimers();

    expect(report).toMatchObject({
      schemaVersion: harnessRunReportSchemaVersion,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      status: "succeeded",
      summary: "Phase shipped.",
      receiptIds: ["receipt_1"],
      changedFiles: ["packages/core/src/harness-run.ts"],
      checks: [{ command: "pnpm test", status: "passed", durationMs: 1200, summary: "green" }],
      safeOutput: { phase: "harness-run" },
      createdAt: "2026-05-22T12:00:00.000Z"
    });
    expect(JSON.stringify(report)).not.toContain("FAKE_TEST_TOKEN");
    expect(JSON.stringify(report)).not.toContain("Bearer secret");
  });

  it("parses JSON reports and normalizes optional arrays", () => {
    const parsed = parseHarnessRunReport(JSON.stringify({
      schemaVersion: "harness-run-report.v1",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      surface: "claude-code",
      status: "blocked",
      summary: "Approval needed.",
      receiptIds: ["receipt_blocked", ""],
      changedFiles: ["apps/cli/src/index.ts"],
      checks: [
        { command: "pnpm typecheck", status: "failed", durationMs: -4, summary: "type drift" },
        { command: "", status: "passed" },
        { command: "ignored", status: "unknown" }
      ],
      warnings: ["needs approval"],
      nextActions: ["request approval"],
      safeOutput: { decision: "needs_approval", password: "secret" },
      createdAt: "2026-05-22T12:30:00.000Z"
    }));

    expect(parsed.ok).toBe(true);
    expect(parsed.errors).toEqual([]);
    expect(parsed.report).toMatchObject({
      status: "blocked",
      receiptIds: ["receipt_blocked"],
      checks: [{ command: "pnpm typecheck", status: "failed", durationMs: 0, summary: "type drift" }],
      safeOutput: { decision: "needs_approval" },
      createdAt: "2026-05-22T12:30:00.000Z"
    });
  });

  it("returns exact validation errors for malformed reports", () => {
    const parsed = parseHarnessRunReport({
      schemaVersion: "old",
      workspaceId: "",
      actorId: 42,
      surface: "",
      status: "maybe",
      summary: ""
    });

    expect(parsed.ok).toBe(false);
    expect(parsed.report).toBeUndefined();
    expect(parsed.errors).toEqual([
      "schemaVersion must be harness-run-report.v1",
      "status must be succeeded, failed, blocked, or cancelled",
      "surface must be a non-empty string",
      "workspaceId must be a non-empty string",
      "projectId must be a non-empty string",
      "actorId must be a non-empty string",
      "summary must be a non-empty string",
      "createdAt must be a valid timestamp"
    ]);
  });

  it("rejects unknown surfaces before they reach receipts or War Room events", () => {
    const parsed = parseHarnessRunReport({
      schemaVersion: "harness-run-report.v1",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "browser-extension",
      status: "succeeded",
      summary: "Unknown surface.",
      createdAt: "2026-05-22T12:30:00.000Z"
    });

    expect(parsed.ok).toBe(false);
    expect(parsed.errors).toContain(
      "surface must be one of: mcp, cli, skill, web, codex, claude-code, chatgpt-desktop, claude-desktop, cursor, hermes, flowly, openclaw, claude-managed-agent"
    );
  });

  it("guards non-JSON and non-object input", () => {
    expect(parseHarnessRunReport("{").errors).toEqual(["report must be valid JSON"]);
    expect(parseHarnessRunReport(null).errors).toEqual(["report must be an object"]);
  });

  it("builds a provider-neutral instruction with an optional file destination", () => {
    const instruction = buildHarnessRunReportInstruction({ outputPath: "/tmp/serai-run-report.json" });
    expect(instruction).toContain("harness-run-report.v1");
    expect(instruction).toContain("safeOutput must contain only summarized, non-secret fields");
    expect(instruction).toContain("Write the JSON report to /tmp/serai-run-report.json.");
  });

  it("ingests a harness report as a receipt and War Room event", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-22T13:00:00.000Z"));
    const store = new InMemoryHubStore(createDemoDataset());
    const result = ingestHarnessRunReportOnStore(store, {
      report: {
        schemaVersion: "harness-run-report.v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_report",
        task: "close product loop",
        status: "succeeded",
        summary: "Everything passed.",
        receiptIds: ["receipt_existing"],
        changedFiles: ["apps/cli/src/index.ts"],
        checks: [{ command: "pnpm test", status: "passed", durationMs: 2500 }],
        warnings: [],
        nextActions: [],
        safeOutput: { gate: "green" },
        createdAt: "2026-05-22T12:59:00.000Z"
      }
    });
    vi.useRealTimers();

    expect(result.receipt).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_report",
      toolName: "hub_ingest_harness_run_report",
      riskLevel: "write",
      status: "executed"
    });
    expect(result.warRoomEvent).toMatchObject({
      eventType: "receipt_committed",
      surface: "codex",
      receiptId: result.receipt.id,
      safePayload: {
        schemaVersion: "harness-run-report.v1",
        status: "succeeded",
        ingestedReceiptId: result.receipt.id
      }
    });
    expect(result.liveItem).toMatchObject({
      // The live item id carries workspace and project: the durable row id derives from this string.
      id: "harness-report:ws_demo:proj_serai:session_report",
      status: "succeeded",
      kind: "session",
      title: "close product loop"
    });
    expect(store.snapshot().receipts.some((receipt) => receipt.id === result.receipt.id)).toBe(true);
    expect(store.snapshot().warRoomEvents.some((event) => event.id === result.warRoomEvent.id)).toBe(true);
  });

  it("deduplicates retried harness reports with one receipt and one War Room event", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const report = {
      schemaVersion: "harness-run-report.v1",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_retry",
      task: "retry proof",
      status: "succeeded",
      summary: "Same report retried.",
      changedFiles: ["packages/core/src/harness-run.ts"],
      checks: [{ command: "pnpm test", status: "passed" }],
      createdAt: "2026-05-22T13:10:00.000Z"
    };

    const first = ingestHarnessRunReportOnStore(store, { report, riskLevel: "destructive" });
    const second = ingestHarnessRunReportOnStore(store, { report, riskLevel: "destructive" });

    expect(second.receipt.id).toBe(first.receipt.id);
    expect(second.warRoomEvent.id).toBe(first.warRoomEvent.id);
    expect(first.receipt.idempotencyKey).toMatch(/^harness_report:/);
    expect(first.receipt.riskLevel).toBe("destructive");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_ingest_harness_run_report")).toHaveLength(1);
    expect(store.snapshot().warRoomEvents.filter((event) => event.eventType === "receipt_committed")).toHaveLength(1);
  });

  it("rejects reports whose embedded scope does not match the authenticated scope before writing", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const report = {
      schemaVersion: "harness-run-report.v1",
      workspaceId: "ws_other",
      projectId: "proj_other",
      actorId: "agent_other",
      surface: "codex",
      sessionId: "session_forged",
      task: "forged report",
      status: "succeeded",
      summary: "This should not land in another scope.",
      changedFiles: ["packages/core/src/harness-run.ts"],
      checks: [{ command: "pnpm test", status: "passed" }],
      createdAt: "2026-05-22T13:20:00.000Z"
    };

    expect(() => ingestHarnessRunReportOnStore(store, {
      report,
      expectedWorkspaceId: "ws_demo",
      expectedProjectId: "proj_serai",
      expectedActorId: "agent_codex"
    })).toThrow("Harness run report workspaceId does not match authenticated scope.");

    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_ingest_harness_run_report")).toHaveLength(0);
    expect(store.snapshot().warRoomEvents.filter((event) => event.eventType === "receipt_committed")).toHaveLength(0);
  });

  // -------------------------------------------------------------------
  // P1.R5 — skill-effectiveness feedback from the run outcome
  // -------------------------------------------------------------------
  describe("P1.R5 — observedLift from run outcome tunes the loaded-skill weight", () => {
    function report(overrides: Record<string, unknown> = {}) {
      return {
        schemaVersion: "harness-run-report.v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_lift",
        task: "effectiveness loop",
        status: "succeeded",
        summary: "ran the gates",
        checks: [{ command: "pnpm test", status: "passed" }, { command: "pnpm typecheck", status: "passed" }],
        createdAt: "2026-05-29T12:00:00.000Z",
        ...overrides
      };
    }

    it("a passing run with full pass-rate RAISES the loaded-skill weight (verdict approved)", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const result = ingestHarnessRunReportOnStore(store, { report: report(), loadedSkillNames: ["serai-skill-forge"] });
      expect(result.skillForgeFeedback).toBeDefined();
      expect(result.skillForgeFeedback?.signalKind).toBe("loaded-skill-used");
      expect(result.skillForgeFeedback?.verdict).toBe("approved");
      expect(result.skillForgeFeedback!.newWeight).toBeGreaterThan(result.skillForgeFeedback!.oldWeight);
      expect(store.snapshot().skillForgeFeedback.some((f) => f.id === result.skillForgeFeedback?.id)).toBe(true);
    });

    it("a failing run LOWERS the loaded-skill weight (verdict rejected)", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const result = ingestHarnessRunReportOnStore(store, {
        report: report({ status: "failed", checks: [{ command: "pnpm test", status: "failed" }, { command: "pnpm typecheck", status: "failed" }] }),
        loadedSkillNames: ["serai-skill-forge"]
      });
      expect(result.skillForgeFeedback?.verdict).toBe("rejected");
      expect(result.skillForgeFeedback!.newWeight).toBeLessThan(result.skillForgeFeedback!.oldWeight);
    });

    it("a mixed pass-rate lifts less than a full pass-rate and stays within clamp bounds", () => {
      const fullStore = new InMemoryHubStore(createDemoDataset());
      const full = ingestHarnessRunReportOnStore(fullStore, { report: report(), loadedSkillNames: ["serai-skill-forge"] });
      const mixedStore = new InMemoryHubStore(createDemoDataset());
      const mixed = ingestHarnessRunReportOnStore(mixedStore, {
        report: report({ checks: [{ command: "pnpm test", status: "passed" }, { command: "pnpm typecheck", status: "failed" }] }),
        loadedSkillNames: ["serai-skill-forge"]
      });
      expect(mixed.skillForgeFeedback!.newWeight).toBeLessThan(full.skillForgeFeedback!.newWeight);
      expect(mixed.skillForgeFeedback!.newWeight).toBeGreaterThanOrEqual(0.05);
      expect(mixed.skillForgeFeedback!.newWeight).toBeLessThanOrEqual(0.6);
    });

    it("emits NO feedback when loadedSkillNames is omitted (opt-in)", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = store.snapshot().skillForgeFeedback.length;
      const result = ingestHarnessRunReportOnStore(store, { report: report() });
      expect(result.skillForgeFeedback).toBeUndefined();
      expect(store.snapshot().skillForgeFeedback.length).toBe(before);
    });

    it("emits NO feedback for a cancelled run even with loadedSkillNames (no-signal outcome)", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const result = ingestHarnessRunReportOnStore(store, {
        report: report({ status: "cancelled" }),
        loadedSkillNames: ["serai-skill-forge"]
      });
      expect(result.skillForgeFeedback).toBeUndefined();
    });

    it("a succeeded run with no checks falls back to a status-only lift and still raises the weight", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const result = ingestHarnessRunReportOnStore(store, {
        report: report({ checks: [] }),
        loadedSkillNames: ["serai-skill-forge"]
      });
      expect(result.skillForgeFeedback?.verdict).toBe("approved");
      expect(result.skillForgeFeedback!.newWeight).toBeGreaterThan(result.skillForgeFeedback!.oldWeight);
    });

    it("does NOT double-apply feedback on a deduplicated re-ingest (idempotency)", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const first = ingestHarnessRunReportOnStore(store, { report: report(), loadedSkillNames: ["serai-skill-forge"] });
      const second = ingestHarnessRunReportOnStore(store, { report: report(), loadedSkillNames: ["serai-skill-forge"] });
      expect(first.skillForgeFeedback).toBeDefined();
      // The retry dedups the receipt, so no second feedback record is appended.
      expect(second.skillForgeFeedback).toBeUndefined();
      expect(store.snapshot().skillForgeFeedback.filter((f) => f.signalKind === "loaded-skill-used")).toHaveLength(1);
    });
  });
});

// The `harness-report` session live item id is workspace/project-salted: the durable row id is
// derived from that string alone, so a session label shared by two projects must not name one row.
describe("harness report live item id", () => {
  const SESSION = "main";

  function report(workspaceId: string, projectId: string, summary: string, status = "succeeded") {
    return {
      schemaVersion: "harness-run-report.v1",
      workspaceId,
      projectId,
      actorId: "agent_codex",
      surface: "codex",
      sessionId: SESSION,
      task: `task for ${workspaceId}`,
      status,
      summary,
      changedFiles: ["packages/core/src/harness-run.ts"],
      checks: [{ command: "pnpm test", status: "passed" }],
      createdAt: "2026-05-22T13:30:00.000Z"
    };
  }

  function seededLiveItem(overrides: Partial<WorkflowLiveItem> & Pick<WorkflowLiveItem, "id">): WorkflowLiveItem {
    return {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      sessionId: SESSION,
      actorId: "agent_codex",
      surface: "codex",
      kind: "session",
      status: "running",
      title: "seeded before the id change",
      sensitivity: "internal",
      safeSummary: {},
      startedAt: "2026-05-22T12:00:00.000Z",
      updatedAt: "2026-05-22T12:00:00.000Z",
      expiresLiveAt: "2026-05-29T12:00:00.000Z",
      ...overrides
    } as WorkflowLiveItem;
  }

  function sessionItems(dataset: HubDataset, workspaceId: string): WorkflowLiveItem[] {
    return dataset.workflowLiveItems.filter((item) => item.workspaceId === workspaceId && item.kind === "session" && item.sessionId === SESSION);
  }

  it("gives two workspaces on one store their own live item for the same session id", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const first = ingestHarnessRunReportOnStore(store, { report: report("ws_demo", "proj_serai", "first workspace") });
    const second = ingestHarnessRunReportOnStore(store, { report: report("ws_other", "proj_other", "second workspace", "failed") });

    expect(first.liveItem?.id).toBeDefined();
    expect(second.liveItem?.id).toBeDefined();
    expect(second.liveItem?.id).not.toBe(first.liveItem?.id);
    // The durable row ids differ too (the Supabase store derives them from the id string alone).
    expect(deterministicUuid(`live-item:${second.liveItem!.id}`)).not.toBe(deterministicUuid(`live-item:${first.liveItem!.id}`));
    const snapshot = store.snapshot();
    expect(sessionItems(snapshot, "ws_demo")).toHaveLength(1);
    expect(sessionItems(snapshot, "ws_other")).toHaveLength(1);
    expect(sessionItems(snapshot, "ws_demo")[0]).toMatchObject({ status: "succeeded", title: "task for ws_demo" });
    expect(sessionItems(snapshot, "ws_other")[0]).toMatchObject({ status: "failed", title: "task for ws_other", projectId: "proj_other" });
  });

  it("does not touch or get refused by another workspace's legacy-id item", () => {
    const dataset = createDemoDataset();
    const foreign = seededLiveItem({ id: `harness-report:${SESSION}`, workspaceId: "ws_other", projectId: "proj_other" });
    dataset.workflowLiveItems.push(foreign);
    const store = new InMemoryHubStore(dataset);

    const result = ingestHarnessRunReportOnStore(store, { report: report("ws_demo", "proj_serai", "own workspace") });

    expect(result.liveItem?.id).not.toBe(foreign.id);
    expect(result.liveItem).toMatchObject({ workspaceId: "ws_demo", projectId: "proj_serai", status: "succeeded" });
    expect(store.snapshot().workflowLiveItems.find((item) => item.id === foreign.id)).toEqual(foreign);
  });

  it("uses one live item for the same workspace and session reported twice", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const first = ingestHarnessRunReportOnStore(store, { report: report("ws_demo", "proj_serai", "first pass", "failed") });
    const second = ingestHarnessRunReportOnStore(store, { report: report("ws_demo", "proj_serai", "second pass") });

    expect(second.receipt.id).not.toBe(first.receipt.id);
    expect(second.liveItem?.id).toBe(first.liveItem?.id);
    expect(first.liveItem?.id).toBe(`harness-report:ws_demo:proj_serai:${SESSION}`);
    expect(sessionItems(store.snapshot(), "ws_demo")).toHaveLength(1);
    expect(sessionItems(store.snapshot(), "ws_demo")[0]?.status).toBe("succeeded");
  });

  it("keeps updating a legacy-id item of the same workspace and project instead of duplicating it", () => {
    const dataset = createDemoDataset();
    dataset.workflowLiveItems.push(seededLiveItem({ id: `harness-report:${SESSION}` }));
    const store = new InMemoryHubStore(dataset);

    const result = ingestHarnessRunReportOnStore(store, { report: report("ws_demo", "proj_serai", "in-flight session") });

    expect(result.liveItem?.id).toBe(`harness-report:${SESSION}`);
    expect(result.liveItem).toMatchObject({ status: "succeeded", startedAt: "2026-05-22T12:00:00.000Z" });
    expect(sessionItems(store.snapshot(), "ws_demo")).toHaveLength(1);
  });

  it.each([
    ["legacy", `harness-report:${SESSION}`],
    ["workspace-salted", `harness-report:ws_demo:${SESSION}`],
    ["project-salted", `harness-report:ws_demo:proj_serai:${SESSION}`]
  ])("keeps updating a hydrated %s item, which carries the persisted UUID instead of the label", (_label, label) => {
    const dataset = createDemoDataset();
    const persistedId = deterministicUuid(`live-item:${label}`);
    dataset.workflowLiveItems.push(seededLiveItem({ id: persistedId }));
    const store = new InMemoryHubStore(dataset);

    const result = ingestHarnessRunReportOnStore(store, { report: report("ws_demo", "proj_serai", "after a refresh") });

    expect(result.liveItem?.id).toBe(persistedId);
    expect(result.liveItem).toMatchObject({ status: "succeeded", startedAt: "2026-05-22T12:00:00.000Z" });
    expect(sessionItems(store.snapshot(), "ws_demo")).toHaveLength(1);
  });

  it("does not adopt a legacy-id item that belongs to another project of the same workspace", () => {
    const dataset = createDemoDataset();
    const sibling = seededLiveItem({ id: `harness-report:${SESSION}`, projectId: "proj_avenoxos" });
    dataset.workflowLiveItems.push(sibling);
    const store = new InMemoryHubStore(dataset);

    const result = ingestHarnessRunReportOnStore(store, { report: report("ws_demo", "proj_serai", "own project") });

    expect(result.liveItem?.id).toBe(`harness-report:ws_demo:proj_serai:${SESSION}`);
    expect(store.snapshot().workflowLiveItems.find((item) => item.id === sibling.id)).toEqual(sibling);
  });

  it("emits no live item id when the report has no session", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { sessionId: _sessionId, ...sessionless } = report("ws_demo", "proj_serai", "no session");

    const result = ingestHarnessRunReportOnStore(store, { report: sessionless });

    expect(result.liveItem?.id).toBeDefined();
    expect(result.liveItem?.id).not.toMatch(/^harness-report:/);
  });

  it("works with a narrow store that exposes no snapshot", () => {
    const backing = new InMemoryHubStore(createDemoDataset());
    const narrow = {
      appendReceipt: backing.appendReceipt.bind(backing),
      emitWarRoomEvent: backing.emitWarRoomEvent.bind(backing),
      appendSkillForgeFeedback: backing.appendSkillForgeFeedback.bind(backing)
    };

    const result = ingestHarnessRunReportOnStore(narrow, { report: report("ws_demo", "proj_serai", "narrow store") });

    expect(result.liveItem?.id).toBe(`harness-report:ws_demo:proj_serai:${SESSION}`);
  });

  it.each(["memory", "jsonl", "sqlite", "mirror"])("separates projects with the same session on the %s backend", (backend) => {
    const directory = mkdtempSync(join(tmpdir(), "serai-harness-project-id-"));
    const store = backend === "memory"
      ? new InMemoryHubStore(createDemoDataset())
      : backend === "jsonl"
        ? new JsonlHubStore(createDemoDataset(), join(directory, "store.jsonl"))
        : backend === "sqlite"
          ? new SqliteHubStore(createDemoDataset(), join(directory, "store.sqlite"))
          : new MirrorSnapshotStore(createDemoDataset(), directory);
    try {
      const first = ingestHarnessRunReportOnStore(store, {
        report: report("ws_demo", "proj_serai", "first project")
      });
      const second = ingestHarnessRunReportOnStore(store, {
        report: report("ws_demo", "proj_avenoxos", "second project")
      });

      expect(first.liveItem?.id).toBe(`harness-report:ws_demo:proj_serai:${SESSION}`);
      expect(second.liveItem?.id).toBe(`harness-report:ws_demo:proj_avenoxos:${SESSION}`);
      expect(second.liveItem?.id).not.toBe(first.liveItem?.id);
      // Two rows, each in its own project: the second report did not overwrite the first.
      const rows = store.snapshot().workflowLiveItems.filter((item) => item.id === first.liveItem?.id || item.id === second.liveItem?.id);
      expect(rows.map((item) => [item.id, item.projectId]).sort()).toEqual([
        [`harness-report:ws_demo:proj_avenoxos:${SESSION}`, "proj_avenoxos"],
        [`harness-report:ws_demo:proj_serai:${SESSION}`, "proj_serai"]
      ]);
    } finally {
      if (store instanceof SqliteHubStore) store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
