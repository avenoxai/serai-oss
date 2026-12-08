import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDiagnosticsBundle } from "../src/diagnostics.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";

describe("diagnostics bundle and policy timeline", () => {
  it("redacts secret-like values in every diagnostics section", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.createDiagnosticsBundle({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      createdBy: "agent_codex",
      actorId: "agent_codex",
      doctor: {
        env: {
          SUPABASE_SERVICE_ROLE_KEY: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
        }
      },
      configRedacted: {
        credentialRef: "vault://supabase/service-role/raw",
        visible: "kept"
      }
    });

    const serialized = JSON.stringify(result.bundle);
    expect(serialized).not.toContain("sk-FAKE_TEST_TOKEN");
    expect(serialized).not.toContain("vault://supabase/service-role/raw");
    expect(result.bundle.sections.configRedacted.data).toMatchObject({ credentialRef: "[redacted]", visible: "kept" });
  });

  it("redacts credential-bearing endpoint keys in exported diagnostic sections", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const endpoint = "https://FAKE_USER:FAKE_PASSWORD@example.test/status";
    const result = store.createDiagnosticsBundle({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      createdBy: "agent_codex",
      doctor: { endpoints: [{ [endpoint]: { status: "failed" } }] },
      configRedacted: { endpoints: { [endpoint]: "configured" } },
      now: new Date("2026-05-17T12:00:00.000Z")
    });

    expect(JSON.stringify(result.bundle)).not.toContain("FAKE_PASSWORD");
    expect(result.bundle.sections.doctor.data).toEqual({
      endpoints: [{ "https://[redacted]@example.test/status": { status: "failed" } }]
    });
    expect(result.bundle.sections.configRedacted.data).toEqual({
      endpoints: { "https://[redacted]@example.test/status": "configured" }
    });
    expect(result.bundle.receiptId).toBe(result.receipt.id);
  });

  it("excludes cross-project receipts and approvals from a project-scoped bundle", () => {
    const dataset = createDemoDataset();
    dataset.approvals.push({
      id: "approval_other_project",
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      reason: "other project",
      riskLevel: "write",
      status: "pending",
      requestedAt: "2026-05-17T12:10:00.000Z"
    });
    dataset.receipts.push({
      id: "receipt_other_project",
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      riskLevel: "write",
      inputHash: "other_input",
      status: "planned",
      startedAt: "2026-05-17T12:11:00.000Z"
    });
    const store = new InMemoryHubStore(dataset);
    const result = store.createDiagnosticsBundle({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      createdBy: "agent_codex"
    });

    const serialized = JSON.stringify(result.bundle);
    expect(serialized).toContain("approval_github_push");
    expect(serialized).not.toContain("approval_other_project");
    expect(serialized).not.toContain("receipt_other_project");
  });

  it("writes a diagnostics receipt for generated bundles", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.createDiagnosticsBundle({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      createdBy: "agent_codex",
      actorId: "agent_codex"
    });

    expect(result.bundle.receiptId).toBe(result.receipt.id);
    expect(result.receipt).toMatchObject({
      toolName: "hub_generate_diagnostics_bundle",
      riskLevel: "read",
      status: "executed"
    });
    expect(store.snapshot().receipts.some((receipt) => receipt.id === result.bundle.receiptId)).toBe(true);
  });

  it("hashes the exact diagnostics sections returned to the caller", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.createDiagnosticsBundle({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      createdBy: "agent_codex",
      doctor: {
        longField: "x".repeat(1000)
      }
    });

    expect(result.receipt.outputHash).toBe(sha256(result.bundle.sections));
    expect((result.bundle.sections.doctor.data as { longField: string }).longField).toBe(`${"x".repeat(800)}...[truncated]`);
  });

  it("orders hook, tool request, policy, approval, and receipt items in the policy timeline", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      now: "2026-05-17T12:00:00.000Z"
    });
    const hook = store.appendHookEvent({
      id: "hook_timeline_order",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "PreToolUse",
      toolName: "github.push_branch",
      decision: "needs_approval",
      reason: "write risk",
      createdAt: "2026-05-17T12:00:01.000Z"
    });
    const policy = store.appendPolicyDecisionEvent({
      id: "policy_timeline_order",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      bundleKey: "tool-routing",
      bundleVersion: "v1",
      decision: "needs_approval",
      resourceKind: "Tool",
      resourceId: "github.push_branch",
      actionFamily: "execute",
      riskLevel: "write",
      matchedPolicyIds: ["policy_write_requires_approval"],
      slicedPolicyIds: ["policy_write_requires_approval"],
      evaluationMs: 2,
      inputHash: sha256({ branch: "main" }),
      createdAt: "2026-05-17T12:00:03.000Z",
      expiresAt: "2026-05-17T12:05:03.000Z"
    });
    const toolRequested = store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.run.id,
      eventType: "ToolRequested",
      status: "waiting_approval",
      title: "github.push_branch requested",
      toolName: "github.push_branch",
      risk: "write",
      hookEventId: hook.id,
      policyDecisionEventId: policy.id,
      safePayload: { branch: "main" },
      occurredAt: "2026-05-17T12:00:02.000Z"
    });
    const approval = store.appendApproval({
      id: "approval_timeline_order",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      reason: "write risk",
      riskLevel: "write",
      status: "pending",
      surface: "codex",
      sessionId: "session_skeleton",
      runId: run.run.id,
      policyDecisionEventId: policy.id,
      requestHash: "request_timeline_order",
      requestedAt: "2026-05-17T12:00:04.000Z"
    });
    const receipt = store.appendReceipt({
      ...createReceipt({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_skeleton",
        toolName: "hub_request_approval",
        riskLevel: "write",
        status: "planned",
        approvalId: approval.id,
        input: { approvalId: approval.id }
      }),
      id: "receipt_timeline_order",
      startedAt: "2026-05-17T12:00:05.000Z"
    });
    store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.run.id,
      eventType: "ApprovalRequired",
      status: "waiting_approval",
      approvalId: approval.id,
      receiptId: receipt.id,
      toolName: "github.push_branch",
      occurredAt: "2026-05-17T12:00:06.000Z"
    });

    const timeline = store.getPolicyTimeline({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.run.id });
    const ordered = timeline.items
      .filter((item) => [hook.id, toolRequested.id, policy.id, approval.id, receipt.id].includes(item.id))
      .map((item) => item.source);

    expect(ordered).toEqual(["hook_event", "run_event", "policy_decision", "approval", "receipt"]);
  });

  it("keeps the newest policy timeline items when a limit truncates the window", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [];
    dataset.policyDecisionEvents = [];
    dataset.approvals = [];
    dataset.receipts = [];
    dataset.runEvents = [];
    dataset.warRoomEvents = [];
    for (let index = 0; index < 5; index += 1) {
      const occurredAt = `2026-05-17T12:00:0${index}.000Z`;
      dataset.receipts.push({
        ...createReceipt({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          toolName: "hub_policy_tail",
          riskLevel: "read",
          status: "executed",
          input: { index }
        }),
        id: `receipt_policy_tail_${index}`,
        startedAt: occurredAt,
        completedAt: occurredAt
      });
    }
    const store = new InMemoryHubStore(dataset);

    const timeline = store.getPolicyTimeline({ workspaceId: "ws_demo", projectId: "proj_serai", limit: 3 });

    expect(timeline.truncated).toBe(true);
    expect(timeline.items.map((item) => item.id)).toEqual([
      "receipt_policy_tail_2",
      "receipt_policy_tail_3",
      "receipt_policy_tail_4"
    ]);
  });
});

describe("structured run recovery diagnostics", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z")); });
  afterEach(() => vi.useRealTimers());
  function bundleFor(outcome: "verifier-error" | "behavioral-reject") {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", now: "2026-05-17T12:00:00.000Z" }).run;
    const receipt = store.appendReceipt({ ...createReceipt({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", toolName: "fixture.check", riskLevel: "read", status: "failed", input: {} }), metadata: { verificationOutcome: outcome } });
    store.recordRunEvent({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.id, eventType: "ToolResult", status: "failed", receiptId: receipt.id, occurredAt: "2026-05-17T12:01:00.000Z" });
    return store.createDiagnosticsBundle({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.id, createdBy: "agent_codex", now: new Date("2026-05-17T12:02:00.000Z") }).bundle;
  }

  it("reports checker errors separately from behavioral rejection using linked receipts", () => {
    const checker = bundleFor("verifier-error");
    const rejection = bundleFor("behavioral-reject");
    expect(checker.sections).toHaveProperty("recoveryAdvice.data.items.0.classification", "verifier-error");
    expect(rejection.sections).toHaveProperty("recoveryAdvice.data.items.0.classification", "behavioral-reject");
    expect(checker.sections).toHaveProperty("recoveryAdvice.data.historyCoverage", "unknown");
  });
});

describe("recovery receipt joins", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z")); });
  afterEach(() => vi.useRealTimers());

  function fixture() {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" }).run;
    const versions = { verifierDigest: "a".repeat(64), inputDigest: "b".repeat(64) };
    for (let i = 0; i < 3; i += 1) {
      const receipt = store.appendReceipt({ ...createReceipt({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", toolName: "fixture.check", riskLevel: "read", status: "failed", input: {} }), id: `failure_${i}`, metadata: { verificationOutcome: "behavioral-reject", verificationInput: versions } });
      store.recordRunEvent({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.id, eventType: "ToolResult", status: "failed", receiptId: receipt.id, occurredAt: `2026-05-17T12:00:0${i}.000Z` });
    }
    return { dataset: store.snapshot(), runId: run.id };
  }
  function project(dataset: ReturnType<typeof createDemoDataset>, runId: string, limit?: number) {
    return buildDiagnosticsBundle(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", runId, createdBy: "agent_codex", receiptId: "diagnostics", now: new Date("2026-05-17T12:02:00.000Z"), limit }).bundle.sections.recoveryAdvice;
  }

  it("joins repeated receipt sequences, compares new bytes and performs no writes", () => {
    const { dataset, runId } = fixture();
    const before = JSON.stringify(dataset);
    const first = project(dataset, runId);
    expect(first).toHaveProperty("data.items.1.action", "escalate");
    expect(first).toHaveProperty("data.items.1.evidenceChange", "unchanged");
    expect(JSON.stringify(dataset)).toBe(before);
    dataset.receipts.find((r) => r.id === "failure_2")!.metadata = { verificationOutcome: "behavioral-reject", verificationInput: { verifierDigest: "c".repeat(64), inputDigest: "b".repeat(64) } };
    expect(project(dataset, runId)).toHaveProperty("data.items.2.action", "recheck");
  });

  it("reports honest truncated and empty windows", () => {
    const { dataset, runId } = fixture();
    expect(project(dataset, runId, 1)).toMatchObject({ count: 1, truncated: true, data: { historyCoverage: "partial" } });
    expect(project(dataset, runId, 1)).toHaveProperty("data.items.0.evidenceChange", "unknown");
    dataset.runEvents = [];
    expect(project(dataset, runId)).toMatchObject({ count: 0, data: { historyCoverage: "unknown", items: [] } });
  });

  it.each(["workspaceId", "projectId", "actorId", "sessionId"] as const)("refuses forged receipt links with mismatched %s", (key) => {
    const { dataset, runId } = fixture();
    const event = dataset.runEvents.find((e) => e.receiptId === "failure_2")!;
    event.sessionId = "session_visible";
    dataset.receipts.find((r) => r.id === "failure_2")![key] = "foreign_private";
    const section = project(dataset, runId);
    expect(JSON.stringify(section)).not.toContain("failure_2");
    expect(JSON.stringify(section)).not.toContain("foreign_private");
    expect(section.count).toBe(2);
  });

  it("does not treat duplicate links as repeated attempts", () => {
    const { dataset, runId } = fixture();
    dataset.receipts = dataset.receipts.filter((r) => r.id === "failure_0");
    const first = dataset.runEvents.find((e) => e.receiptId === "failure_0")!;
    dataset.runEvents.push({ ...first, id: "duplicate_link", sequence: 100 });
    const section = project(dataset, runId);
    expect(section.count).toBe(1);
    expect(section).toHaveProperty("data.items.0.evidenceChange", "unknown");
  });

  it("ignores worker/event prose, malformed machine observations and prompt metadata", () => {
    const { dataset, runId } = fixture();
    const raw = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    for (const r of dataset.receipts) r.metadata = { exception: "verifier-error; permission denied; budget exhausted", prompt: raw, verificationOutcome: { status: "verifier-error" } };
    for (const e of dataset.runEvents) e.safePayload = { verificationOutcome: "verifier-error", policyDecision: "block" };
    const section = project(dataset, runId);
    expect(section).toHaveProperty("data.items.0.classification", "unknown");
    expect(JSON.stringify(section)).not.toContain(raw);
    expect(JSON.stringify(section)).not.toContain("permission denied");
  });

  it("honors native policy, executor and provider retry codes without starting a retry", () => {
    const { dataset, runId } = fixture();
    const receiptsBefore = dataset.receipts.length;
    dataset.receipts.find((r) => r.id === "failure_0")!.metadata = { policyDecision: "block", executorOutcome: "timed_out" };
    dataset.receipts.find((r) => r.id === "failure_1")!.metadata = { executorOutcome: "timed_out", providerFailure: { retryable: false, doNotRetrySameRoute: true } };
    dataset.receipts.find((r) => r.id === "failure_2")!.metadata = { blockCode: "budget_exhausted" };
    const section = project(dataset, runId);
    expect(section).toHaveProperty("data.items.0.action", "wait-for-authority");
    expect(section).toHaveProperty("data.items.1.action", "escalate");
    expect(section).toHaveProperty("data.items.2.classification", "budget-exhausted");
    expect(dataset.receipts.length).toBe(receiptsBefore);
  });
});
