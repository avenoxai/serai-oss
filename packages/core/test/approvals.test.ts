import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPROVAL_LIFETIME_METADATA_KEY,
  APPROVAL_MAX_TTL_MINUTES,
  DecisionRefusalError,
  approvalLifetimeState,
  boundInputDisplay,
  createApprovalPlan,
  expiredApprovalCandidatesFromDataset,
  gateApprovalLifetimeMarker,
  gateApprovalPendingTtlMinutes,
  gateApprovalRequestLifetime,
  listPendingApprovalsFromDataset,
  sweepExpiredApprovalsOnStore,
  validateApprovalForTool,
  type ApprovalInput
} from "../src/approvals.js";
import { approvalDeadlineDisplay, boundInputVerificationJson, verifiedBoundInput } from "../src/approval-display.js";
import { resolveToolForScope } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256, stableJson } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { DEFAULT_TUNING } from "../src/tuning/defaults.js";
import { applyTuningOverrides } from "../src/tuning/validate.js";
import type { ApprovalRequest, RiskLevel, ToolCallReceipt } from "../src/types.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const baseInput: ApprovalInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  toolName: "github.push_branch",
  reason: "Ship v0 skeleton",
  riskLevel: "write"
};

describe("createApprovalPlan — approval shape", () => {
  it("emits an approval with status 'pending'", () => {
    const { approval } = createApprovalPlan(baseInput);
    expect(approval.status).toBe("pending");
  });

  it("echoes the requested riskLevel verbatim", () => {
    const writePlan = createApprovalPlan({ ...baseInput, riskLevel: "write" });
    const externalPlan = createApprovalPlan({ ...baseInput, riskLevel: "external" });
    const destructivePlan = createApprovalPlan({ ...baseInput, riskLevel: "destructive" });

    expect(writePlan.approval.riskLevel).toBe<RiskLevel>("write");
    expect(externalPlan.approval.riskLevel).toBe<RiskLevel>("external");
    expect(destructivePlan.approval.riskLevel).toBe<RiskLevel>("destructive");
  });

  it("emits requestedAt as a parseable ISO 8601 timestamp", () => {
    const { approval } = createApprovalPlan(baseInput);
    expect(approval.requestedAt).toMatch(ISO_PATTERN);
    expect(Number.isNaN(Date.parse(approval.requestedAt))).toBe(false);
  });

  it("emits approval.id as a UUID v4-style string", () => {
    const { approval } = createApprovalPlan(baseInput);
    expect(approval.id).toMatch(UUID_PATTERN);
  });

  it("passes through workspaceId, projectId, actorId, toolName, and reason", () => {
    const { approval } = createApprovalPlan(baseInput);
    expect(approval.workspaceId).toBe(baseInput.workspaceId);
    expect(approval.projectId).toBe(baseInput.projectId);
    expect(approval.actorId).toBe(baseInput.actorId);
    expect(approval.toolName).toBe(baseInput.toolName);
    expect(approval.reason).toBe(baseInput.reason);
  });

  it("stores surface, session, run, and idempotency metadata when provided", () => {
    const { approval, receipt } = createApprovalPlan({
      ...baseInput,
      surface: "codex",
      sessionId: "session_bound",
      runId: "run_bound",
      idempotencyKey: "approval-bound-key"
    });
    expect(approval).toMatchObject({
      surface: "codex",
      sessionId: "session_bound",
      runId: "run_bound",
      metadata: { idempotencyKey: "approval-bound-key" }
    });
    expect(receipt).toMatchObject({
      sessionId: "session_bound",
      idempotencyKey: "approval-bound-key"
    });
    expect(receipt.metadata).toMatchObject({ idempotencyKey: "approval-bound-key" });
  });

  it("omits projectId when caller did not pass one (global-scope approval)", () => {
    const { approval } = createApprovalPlan({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      toolName: "smartlead.create_campaign",
      reason: "global external action",
      riskLevel: "external"
    });
    expect(approval.projectId).toBeUndefined();
  });
});

describe("createApprovalPlan — expiry / TTL handling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("computes expiresAt at requestedAt + ttlMinutes * 60_000 ms (15 min)", () => {
    const { approval } = createApprovalPlan({ ...baseInput, ttlMinutes: 15 });
    expect(approval.expiresAt).toBeDefined();

    const requested = Date.parse(approval.requestedAt);
    const expires = Date.parse(approval.expiresAt!);
    expect(expires - requested).toBe(15 * 60_000);
  });

  it("computes expiresAt for a long TTL (24h = 1440 min)", () => {
    const { approval } = createApprovalPlan({ ...baseInput, ttlMinutes: 1440 });
    const delta = Date.parse(approval.expiresAt!) - Date.parse(approval.requestedAt);
    expect(delta).toBe(1440 * 60_000);
  });

  it("computes expiresAt for sub-minute resolution via ttlMinutes=1", () => {
    const { approval } = createApprovalPlan({ ...baseInput, ttlMinutes: 1 });
    const delta = Date.parse(approval.expiresAt!) - Date.parse(approval.requestedAt);
    expect(delta).toBe(60_000);
  });

  it("emits expiresAt as a parseable ISO 8601 timestamp", () => {
    const { approval } = createApprovalPlan({ ...baseInput, ttlMinutes: 30 });
    expect(approval.expiresAt).toMatch(ISO_PATTERN);
    expect(Number.isNaN(Date.parse(approval.expiresAt!))).toBe(false);
  });

  it("omits expiresAt when ttlMinutes is undefined (no expiry)", () => {
    const { approval } = createApprovalPlan({ ...baseInput });
    expect(approval.expiresAt).toBeUndefined();
  });

  it("locks requestedAt to the frozen wall clock", () => {
    const { approval } = createApprovalPlan(baseInput);
    expect(approval.requestedAt).toBe("2026-05-17T12:00:00.000Z");
  });

  // The central ceiling: no approval may be asked to live longer than 30 days, whatever a caller
  // reaching requestApproval sends. Without it, ttlMinutes: 5_000_000 mints a 9.5-year standing
  // capability — the exact shape this lifetime work exists to remove.
  it.each<[string, number, number]>([
    ["one minute below the ceiling", APPROVAL_MAX_TTL_MINUTES - 1, APPROVAL_MAX_TTL_MINUTES - 1],
    ["the ceiling itself", APPROVAL_MAX_TTL_MINUTES, APPROVAL_MAX_TTL_MINUTES],
    ["one minute above the ceiling", APPROVAL_MAX_TTL_MINUTES + 1, APPROVAL_MAX_TTL_MINUTES],
    ["a 9.5-year request", 5_000_000, APPROVAL_MAX_TTL_MINUTES],
    ["an ordinary 30-minute TTL", 30, 30]
  ])("clamps ttlMinutes to the 30-day ceiling — %s", (_label, requested, effective) => {
    const { approval } = createApprovalPlan({ ...baseInput, ttlMinutes: requested });
    const delta = Date.parse(approval.expiresAt!) - Date.parse(approval.requestedAt);
    expect(delta).toBe(effective * 60_000);
  });

  it("pins the ceiling at 30 days, the same number the repo uses for share lifetimes", () => {
    expect(APPROVAL_MAX_TTL_MINUTES).toBe(30 * 24 * 60);
  });

  // Explicit finite zero is the legacy no-expiry convention; malformed numbers are not.
  it("preserves explicit zero ttlMinutes as no expiry", () => {
    const { approval } = createApprovalPlan({ ...baseInput, ttlMinutes: 0 });
    expect(approval.expiresAt).toBeUndefined();
  });

  it("leaves a negative ttlMinutes producing an already-expired row, exactly as before", () => {
    const { approval } = createApprovalPlan({ ...baseInput, ttlMinutes: -30 });
    expect(Date.parse(approval.expiresAt!)).toBe(Date.parse(approval.requestedAt) - 30 * 60_000);
    expect(approvalLifetimeState(approval, Date.parse(approval.requestedAt))).toMatchObject({
      kind: "wait",
      expired: true
    });
  });

  it.each([
    ["NaN", Number.NaN], ["Infinity", Number.POSITIVE_INFINITY], ["-Infinity", Number.NEGATIVE_INFINITY],
    ["numeric string", "15"], ["null", null], ["boolean", false]
  ])(
    "refuses supplied invalid ttlMinutes %s without storing an unbounded request",
    (_label, ttlMinutes) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = structuredClone(store.snapshot());
      const request = () => store.requestApproval({ ...baseInput, ttlMinutes: ttlMinutes as number });
      expect(request).toThrow(DecisionRefusalError);
      expect(request).toThrow("Approval ttlMinutes must be a finite number when supplied.");
      expect(store.snapshot()).toEqual(before);
    }
  );
});

describe("createApprovalPlan — receipt shape and linkage", () => {
  it("creates a receipt with toolName 'hub_request_approval'", () => {
    const { receipt } = createApprovalPlan(baseInput);
    expect(receipt.toolName).toBe("hub_request_approval");
  });

  it("creates a receipt with status 'blocked' (approval gates execution)", () => {
    const { receipt } = createApprovalPlan(baseInput);
    expect(receipt.status).toBe("blocked");
  });

  it("links receipt.approvalId to the approval.id", () => {
    const plan = createApprovalPlan(baseInput);
    expect(plan.receipt.approvalId).toBe(plan.approval.id);
    expect(plan.approval.requestReceiptId).toBe(plan.receipt.id);
  });

  it("propagates riskLevel onto the receipt", () => {
    const writePlan = createApprovalPlan({ ...baseInput, riskLevel: "write" });
    const externalPlan = createApprovalPlan({ ...baseInput, riskLevel: "external" });
    const destructivePlan = createApprovalPlan({ ...baseInput, riskLevel: "destructive" });

    expect(writePlan.receipt.riskLevel).toBe(writePlan.approval.riskLevel);
    expect(externalPlan.receipt.riskLevel).toBe(externalPlan.approval.riskLevel);
    expect(destructivePlan.receipt.riskLevel).toBe(destructivePlan.approval.riskLevel);
  });

  it("computes receipt.inputHash as sha256 of the full ApprovalInput object passed in", () => {
    const input: ApprovalInput = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      reason: "ship branch",
      riskLevel: "write",
      ttlMinutes: 30
    };
    const { receipt } = createApprovalPlan(input);
    expect(receipt.inputHash).toBe(sha256(input));
  });

  it("passes workspaceId, projectId, actorId through to the receipt", () => {
    const { receipt } = createApprovalPlan(baseInput);
    expect(receipt.workspaceId).toBe(baseInput.workspaceId);
    expect(receipt.projectId).toBe(baseInput.projectId);
    expect(receipt.actorId).toBe(baseInput.actorId);
  });
});

describe("createApprovalPlan — uniqueness across calls", () => {
  it("produces distinct approval.id values on repeated calls", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      ids.add(createApprovalPlan(baseInput).approval.id);
    }
    expect(ids.size).toBe(20);
  });

  it("produces distinct receipt.id values on repeated calls", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      ids.add(createApprovalPlan(baseInput).receipt.id);
    }
    expect(ids.size).toBe(20);
  });

  it("approval.id and receipt.id are always different within one plan", () => {
    const plan = createApprovalPlan(baseInput);
    expect(plan.approval.id).not.toBe(plan.receipt.id);
  });

  it("inputHash is identical across calls with identical input payloads", () => {
    // Two calls with the same input data should produce the same input hash
    // (only the random ids and timestamps drift between calls).
    const a = createApprovalPlan(baseInput);
    const b = createApprovalPlan(baseInput);
    expect(a.receipt.inputHash).toBe(b.receipt.inputHash);
  });
});

describe("createApprovalPlan — type signature note", () => {
  // The ApprovalInput type uses Exclude<RiskLevel, "read">, so passing "read"
  // is rejected at compile time, not at runtime. Asserting the type contract
  // here keeps the intent explicit and breaks the test if the type widens.
  it("ApprovalInput.riskLevel excludes 'read' at the type level", () => {
    const writeRisk: ApprovalInput["riskLevel"] = "write";
    const externalRisk: ApprovalInput["riskLevel"] = "external";
    const destructiveRisk: ApprovalInput["riskLevel"] = "destructive";
    // The line below would fail to compile if uncommented:
    //   const readRisk: ApprovalInput["riskLevel"] = "read";
    expect([writeRisk, externalRisk, destructiveRisk]).toEqual([
      "write",
      "external",
      "destructive"
    ]);
  });
});

describe("sweepExpiredApprovalsOnStore — expiry-only janitor", () => {
  function freshStore() {
    const dataset = createDemoDataset();
    dataset.approvals = [];
    dataset.receipts = [];
    return new InMemoryHubStore(dataset);
  }

  function seedApproval(
    store: InMemoryHubStore,
    overrides: Partial<ApprovalInput> & { status?: ApprovalRequest["status"]; requestedAt?: string; expiresAt?: string }
  ): ApprovalRequest {
    const { status, requestedAt, expiresAt, ...inputOverrides } = overrides;
    const plan = createApprovalPlan({
      ...baseInput,
      idempotencyKey: `sweep-test-${store.snapshot().approvals.length}`,
      ...inputOverrides
    });
    if (status) plan.approval.status = status;
    if (requestedAt) plan.approval.requestedAt = requestedAt;
    if (expiresAt) plan.approval.expiresAt = expiresAt;
    store.appendApproval(plan.approval);
    return plan.approval;
  }

  it("expires only pending approvals with a passed expiresAt and records one receipt per row", () => {
    const store = freshStore();
    const expiredTtl = seedApproval(store, {
      status: "pending",
      requestedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:30:00.000Z"
    });
    const noTtl = seedApproval(store, {
      status: "pending",
      requestedAt: "2026-01-01T00:01:00.000Z"
    });
    const approved = seedApproval(store, {
      status: "approved",
      requestedAt: "2026-01-01T00:02:00.000Z",
      expiresAt: "2026-01-01T00:30:00.000Z"
    });
    const rejected = seedApproval(store, {
      status: "rejected",
      requestedAt: "2026-01-01T00:03:00.000Z",
      expiresAt: "2026-01-01T00:30:00.000Z"
    });

    const result = sweepExpiredApprovalsOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now: "2026-01-01T01:00:00.000Z"
    });

    expect(result.expired).toHaveLength(1);
    expect(result.expired[0]!.approval.id).toBe(expiredTtl.id);
    expect(result.expired[0]!.approval.status).toBe("expired");
    expect(result.expired[0]!.approval.decisionReason).toBe("expired-unattended");
    expect(result.expired[0]!.receipt).toMatchObject({
      toolName: "hub_expire_approval",
      status: "executed",
      approvalId: expiredTtl.id,
      metadata: { resolution: "expired-unattended" }
    });
    expect(store.snapshot().approvals.find((approval) => approval.id === noTtl.id)?.status).toBe("pending");
    expect(store.snapshot().approvals.find((approval) => approval.id === approved.id)?.status).toBe("approved");
    expect(store.snapshot().approvals.find((approval) => approval.id === rejected.id)?.status).toBe("rejected");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_expire_approval")).toHaveLength(1);
  });

  it("survives concurrent approval decisions without crashing or stranding remaining expired candidates", () => {
    const store = freshStore();
    const firstExpired = seedApproval(store, {
      status: "pending",
      requestedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:30:00.000Z"
    });
    const secondExpired = seedApproval(store, {
      status: "pending",
      requestedAt: "2026-01-01T00:01:00.000Z",
      expiresAt: "2026-01-01T00:30:00.000Z"
    });

    const origExpire = store.expireApproval.bind(store);
    let called = 0;
    store.expireApproval = (input) => {
      called += 1;
      if (called === 1) {
        const row = (store as any).dataset.approvals.find((a: ApprovalRequest) => a.id === firstExpired.id);
        row.status = "approved";
        row.decidedAt = "2026-01-01T00:25:00.000Z";
      }
      return origExpire(input);
    };

    const result = sweepExpiredApprovalsOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now: "2026-01-01T01:00:00.000Z"
    });

    expect(result.expired).toHaveLength(1);
    expect(result.expired[0]!.approval.id).toBe(secondExpired.id);
    expect(result.expired[0]!.approval.status).toBe("expired");
    expect(store.snapshot().approvals.find((a) => a.id === firstExpired.id)?.status).toBe("approved");
    expect(store.snapshot().approvals.find((a) => a.id === secondExpired.id)?.status).toBe("expired");
  });

  it("selects expired candidates without mutating for dry-run callers", () => {
    const store = freshStore();
    const expiredTtl = seedApproval(store, {
      status: "pending",
      expiresAt: "2026-01-01T00:30:00.000Z"
    });

    const candidates = expiredApprovalCandidatesFromDataset(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now: "2026-01-01T01:00:00.000Z"
    });

    expect(candidates.map((approval) => approval.id)).toEqual([expiredTtl.id]);
    expect(store.snapshot().approvals.find((approval) => approval.id === expiredTtl.id)?.status).toBe("pending");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_expire_approval")).toHaveLength(0);
  });

  it("rejects attempts to use the expiry transition as an approval decision primitive", () => {
    const store = freshStore();
    const approval = seedApproval(store, {
      status: "pending",
      expiresAt: "2026-01-01T00:30:00.000Z"
    });

    expect(() => store.expireApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: approval.id,
      now: "2026-01-01T01:00:00.000Z",
      resolution: "approved" as "expired-unattended"
    })).toThrow(/Unsupported approval expiry resolution/);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.status).toBe("pending");
  });
});

describe("validateApprovalForTool — scoped approval binding", () => {
  it("rejects an input-bound approval when the invocation omits inputHash", () => {
    const dataset = createDemoDataset();
    const tool = resolveToolForScope(dataset, "ws_demo", "proj_serai", "github.push_branch");
    expect(tool).toBeDefined();
    const plan = createApprovalPlan({
      ...baseInput,
      input: { repo: "avenox/serai", branch: "main" }
    });
    plan.approval.status = "approved";
    dataset.approvals.push(plan.approval);

    const result = validateApprovalForTool({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: plan.approval.id,
      tool: tool!
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/input hash is required/i);
  });

  it("rejects a session-bound approval when the invocation omits sessionId", () => {
    const dataset = createDemoDataset();
    const tool = resolveToolForScope(dataset, "ws_demo", "proj_serai", "github.push_branch");
    expect(tool).toBeDefined();
    const plan = createApprovalPlan({
      ...baseInput,
      sessionId: "session_skeleton"
    });
    plan.approval.status = "approved";
    dataset.approvals.push(plan.approval);

    const result = validateApprovalForTool({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: plan.approval.id,
      tool: tool!
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/session is required/i);
  });

  it("rejects a surface-bound approval when the invocation uses another surface", () => {
    const dataset = createDemoDataset();
    const tool = resolveToolForScope(dataset, "ws_demo", "proj_serai", "github.push_branch");
    expect(tool).toBeDefined();
    const plan = createApprovalPlan({
      ...baseInput,
      surface: "codex"
    });
    plan.approval.status = "approved";
    dataset.approvals.push(plan.approval);

    const result = validateApprovalForTool({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "mcp",
      approvalId: plan.approval.id,
      tool: tool!
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/surface does not match/i);
  });

  it("rejects a run-bound approval when the invocation uses another run", () => {
    const dataset = createDemoDataset();
    const tool = resolveToolForScope(dataset, "ws_demo", "proj_serai", "github.push_branch");
    expect(tool).toBeDefined();
    const plan = createApprovalPlan({
      ...baseInput,
      runId: "run_a"
    });
    plan.approval.status = "approved";
    dataset.approvals.push(plan.approval);

    const result = validateApprovalForTool({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      runId: "run_b",
      approvalId: plan.approval.id,
      tool: tool!
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/run does not match/i);
  });

  it("validates only when session and input hash both match the approved request", () => {
    const dataset = createDemoDataset();
    const tool = resolveToolForScope(dataset, "ws_demo", "proj_serai", "github.push_branch");
    expect(tool).toBeDefined();
    const toolInput = { repo: "avenox/serai", branch: "main" };
    const plan = createApprovalPlan({
      ...baseInput,
      sessionId: "session_skeleton",
      input: toolInput
    });
    plan.approval.status = "approved";
    dataset.approvals.push(plan.approval);

    const result = validateApprovalForTool({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      approvalId: plan.approval.id,
      tool: tool!,
      inputHash: sha256(toolInput)
    });

    expect(result.valid).toBe(true);
  });
});

describe("listPendingApprovalsFromDataset — P4.R5 async-approval poll primitive", () => {
  // Build a fresh, fully-controlled approvals list per test so assertions pin behaviour
  // rather than demo-fixture incidentals. Each fresh dataset is a per-test copy.
  function seedApproval(
    dataset: ReturnType<typeof createDemoDataset>,
    overrides: Partial<ApprovalInput> & { status?: ApprovalRequest["status"]; requestedAt?: string; expiresAt?: string }
  ): ApprovalRequest {
    const { status, requestedAt, expiresAt, ...inputOverrides } = overrides;
    const plan = createApprovalPlan({ ...baseInput, projectId: undefined, ...inputOverrides });
    if (status) plan.approval.status = status;
    if (requestedAt) plan.approval.requestedAt = requestedAt;
    if (expiresAt) plan.approval.expiresAt = expiresAt;
    dataset.approvals.push(plan.approval);
    return plan.approval;
  }

  function freshEmptyDataset() {
    const dataset = createDemoDataset();
    dataset.approvals = [];
    return dataset;
  }

  it("defaults to status pending — decided approvals are not surfaced", () => {
    const dataset = freshEmptyDataset();
    seedApproval(dataset, { status: "pending" });
    seedApproval(dataset, { status: "approved" });
    seedApproval(dataset, { status: "rejected" });
    seedApproval(dataset, { status: "expired" });

    const { approvals } = listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo" });

    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.status).toBe("pending");
  });

  it("honours an explicit status filter (approved + rejected)", () => {
    const dataset = freshEmptyDataset();
    seedApproval(dataset, { status: "pending" });
    const approved = seedApproval(dataset, { status: "approved" });
    const rejected = seedApproval(dataset, { status: "rejected" });

    const { approvals } = listPendingApprovalsFromDataset(dataset, {
      workspaceId: "ws_demo",
      status: ["approved", "rejected"]
    });

    expect(approvals.map((a) => a.id).sort()).toEqual([approved.id, rejected.id].sort());
  });

  it("scopes by actorId, sessionId and runId", () => {
    const dataset = freshEmptyDataset();
    const mine = seedApproval(dataset, { actorId: "agent_codex", sessionId: "session_a", runId: "run_a" });
    seedApproval(dataset, { actorId: "agent_other", sessionId: "session_a", runId: "run_a" });
    seedApproval(dataset, { actorId: "agent_codex", sessionId: "session_b", runId: "run_a" });
    seedApproval(dataset, { actorId: "agent_codex", sessionId: "session_a", runId: "run_b" });

    const { approvals } = listPendingApprovalsFromDataset(dataset, {
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      sessionId: "session_a",
      runId: "run_a"
    });

    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.id).toBe(mine.id);
  });

  it("isolates by workspace — never leaks another workspace's pending approvals", () => {
    const dataset = freshEmptyDataset();
    seedApproval(dataset, { workspaceId: "ws_demo" });
    seedApproval(dataset, { workspaceId: "ws_other" });

    const { approvals } = listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo" });

    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.workspaceId).toBe("ws_demo");
  });

  it("keeps workspace-global polls from leaking project-scoped approvals", () => {
    const dataset = freshEmptyDataset();
    const globalApproval = seedApproval(dataset, {
      projectId: undefined,
      reason: "workspace-global approval"
    });
    seedApproval(dataset, {
      projectId: "proj_serai",
      reason: "project approval"
    });

    const { approvals } = listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo" });

    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.id).toBe(globalApproval.id);
  });

  it("includes workspace-global and matching project approvals when polling a project", () => {
    const dataset = freshEmptyDataset();
    seedApproval(dataset, {
      projectId: undefined,
      reason: "workspace-global approval",
      requestedAt: "2026-03-01T00:00:00.000Z"
    });
    seedApproval(dataset, {
      projectId: "proj_serai",
      reason: "matching project approval",
      requestedAt: "2026-03-02T00:00:00.000Z"
    });
    seedApproval(dataset, {
      projectId: "proj_other",
      reason: "other project approval",
      requestedAt: "2026-03-03T00:00:00.000Z"
    });

    const { approvals } = listPendingApprovalsFromDataset(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });

    expect(approvals.map((approval) => approval.reason)).toEqual([
      "workspace-global approval",
      "matching project approval"
    ]);
  });

  it("treats a pending-but-past-expiry approval as expired only when a clock is supplied", () => {
    const dataset = freshEmptyDataset();
    seedApproval(dataset, { status: "pending", expiresAt: "2026-01-01T00:00:00.000Z" });

    // No clock → status is taken at face value, so it still reads as pending.
    expect(listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo" }).approvals).toHaveLength(1);

    // Clock past expiry → dropped from the default pending filter...
    const after = "2026-02-01T00:00:00.000Z";
    expect(
      listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo", now: after }).approvals
    ).toHaveLength(0);

    // ...and surfaces under an explicit expired filter.
    expect(
      listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo", status: ["expired"], now: after }).approvals
    ).toHaveLength(1);
  });

  it.each(["not-a-clock", "2026-02-30T10:00:00Z", "2026-05-19T10:00:00", "Tue, 19 May 2026 10:00:00 GMT"])(
    "keeps display-only listing lenient for a non-instant clock %j",
    (now) => {
      const dataset = freshEmptyDataset();
      const pending = seedApproval(dataset, { status: "pending", expiresAt: "2026-01-01T00:00:00.000Z" });
      expect(listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo", now }).approvals.map((item) => item.id))
        .toEqual([pending.id]);
      expect(listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo", now, status: ["expired"] }).approvals)
        .toEqual([]);
    }
  );

  it("treats an approval as expired at the exact expiresAt boundary", () => {
    const dataset = freshEmptyDataset();
    seedApproval(dataset, { status: "pending", expiresAt: "2026-01-01T00:00:00.000Z" });

    expect(
      listPendingApprovalsFromDataset(dataset, {
        workspaceId: "ws_demo",
        now: "2026-01-01T00:00:00.000Z"
      }).approvals
    ).toHaveLength(0);
    expect(
      listPendingApprovalsFromDataset(dataset, {
        workspaceId: "ws_demo",
        status: ["expired"],
        now: "2026-01-01T00:00:00.000Z"
      }).approvals
    ).toHaveLength(1);
  });

  it("orders by requestedAt ascending and applies the limit", () => {
    const dataset = freshEmptyDataset();
    seedApproval(dataset, { reason: "third", requestedAt: "2026-03-03T00:00:00.000Z" });
    seedApproval(dataset, { reason: "first", requestedAt: "2026-03-01T00:00:00.000Z" });
    seedApproval(dataset, { reason: "second", requestedAt: "2026-03-02T00:00:00.000Z" });

    const all = listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo" }).approvals;
    expect(all.map((a) => a.reason)).toEqual(["first", "second", "third"]);

    const limited = listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo", limit: 2 }).approvals;
    expect(limited.map((a) => a.reason)).toEqual(["first", "second"]);
  });

  it("uses scoped tuning for the omitted limit while preserving filters, order, and explicit precedence", () => {
    const dataset = freshEmptyDataset();
    for (let day = 12; day >= 1; day -= 1) {
      seedApproval(dataset, {
        actorId: "agent_codex",
        reason: `matching-${day}`,
        requestedAt: `2026-03-${String(day).padStart(2, "0")}T00:00:00.000Z`
      });
    }
    seedApproval(dataset, {
      actorId: "agent_other",
      reason: "filtered-other-actor",
      requestedAt: "2026-02-01T00:00:00.000Z"
    });
    const tuning = applyTuningOverrides(DEFAULT_TUNING, { "approvals.listDefaultLimit": 10 }, 1);

    const tuned = listPendingApprovalsFromDataset(dataset, {
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      tuning
    });
    expect(tuned.approvals.map((approval) => approval.reason)).toEqual(
      Array.from({ length: 10 }, (_, index) => `matching-${index + 1}`)
    );

    const explicit = listPendingApprovalsFromDataset(dataset, {
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      limit: 11,
      tuning
    });
    expect(explicit.approvals.map((approval) => approval.reason)).toEqual(
      Array.from({ length: 11 }, (_, index) => `matching-${index + 1}`)
    );
  });

  it.each([
    { excluded: { actorId: "agent_other" }, filter: { actorId: "agent_codex" }, label: "actor" },
    { excluded: { projectId: "proj_other" }, filter: { projectId: "proj_serai" }, label: "project" },
    { excluded: { status: "approved" as const }, filter: {}, label: "status" }
  ])("filters $label before the scoped limit through the synchronous store read", ({ excluded, filter }) => {
    const dataset = freshEmptyDataset();
    // Enough older excluded rows to consume the whole tuned page if limiting happens first.
    for (let day = 1; day <= 12; day += 1) {
      seedApproval(dataset, { ...excluded, reason: "excluded", requestedAt: "2026-02-01T00:00:00.000Z" });
      seedApproval(dataset, { reason: `matching-${day}`, requestedAt: `2026-03-${String(day).padStart(2, "0")}T00:00:00.000Z` });
    }
    const store = new InMemoryHubStore(dataset);
    const tuning = applyTuningOverrides(DEFAULT_TUNING, { "approvals.listDefaultLimit": 10 }, 1);
    const result = store.listPendingApprovals({ workspaceId: "ws_demo", ...filter, tuning });
    expect(result.approvals.map((approval) => approval.reason)).toEqual(
      Array.from({ length: 10 }, (_, index) => `matching-${index + 1}`)
    );
  });

  it("keeps the registry default for legacy callers that omit tuning and limit", () => {
    const dataset = freshEmptyDataset();
    for (let index = 0; index < 55; index += 1) seedApproval(dataset, { reason: `legacy-${index}` });
    expect(new InMemoryHubStore(dataset).listPendingApprovals({ workspaceId: "ws_demo" }).approvals).toHaveLength(50);
  });

  it.each([
    { limit: 0, expectedReasons: [] },
    { limit: -1, expectedReasons: [] },
    { limit: 2.9, expectedReasons: ["first", "second"] }
  ])("normalizes limit boundary $limit", ({ limit, expectedReasons }) => {
    const dataset = freshEmptyDataset();
    seedApproval(dataset, { reason: "first", requestedAt: "2026-03-01T00:00:00.000Z" });
    seedApproval(dataset, { reason: "second", requestedAt: "2026-03-02T00:00:00.000Z" });
    seedApproval(dataset, { reason: "third", requestedAt: "2026-03-03T00:00:00.000Z" });

    const approvals = listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo", limit }).approvals;

    expect(approvals.map((approval) => approval.reason)).toEqual(expectedReasons);
  });

  it("is read-only — polling never mutates the underlying approvals (no decide path)", () => {
    const dataset = freshEmptyDataset();
    seedApproval(dataset, { status: "pending" });
    const before = dataset.approvals.map((a) => ({ id: a.id, status: a.status }));

    listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo" });
    listPendingApprovalsFromDataset(dataset, { workspaceId: "ws_demo", status: ["approved"] });

    expect(dataset.approvals.map((a) => ({ id: a.id, status: a.status }))).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// The two lifetimes of a gate-created approval (jevfix2-0920 lane A).
//
// `expiresAt` bounds how long a PENDING request waits for a human. For an approval the
// governed-invocation gate opened, a second deadline — decidedAt + the stamped grant minutes —
// bounds how long the GRANT is usable. The Friday/Monday case is the whole point: a request made
// on Friday evening and approved on Monday morning must still be usable.
// ---------------------------------------------------------------------------

const FRIDAY_EVENING = "2026-09-18T18:00:00.000Z";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Build a gate-created approval exactly as `handleApprovalGate` would, at a chosen request time. */
function gateApprovalPlan(options: {
  requestedAtMs: number;
  status?: ApprovalRequest["status"];
  decidedAtMs?: number;
  grantTtlMinutes?: number;
  marker?: unknown;
  ttlMinutes?: number;
}): { approval: ApprovalRequest; receipt: ToolCallReceipt } {
  vi.setSystemTime(new Date(options.requestedAtMs));
  const lifetime = gateApprovalRequestLifetime();
  const { approval, receipt } = createApprovalPlan({
    ...baseInput,
    ttlMinutes: options.ttlMinutes ?? lifetime.ttlMinutes,
    metadata:
      "marker" in options
        ? { [APPROVAL_LIFETIME_METADATA_KEY]: options.marker }
        : options.grantTtlMinutes === undefined
          ? lifetime.metadata
          : { [APPROVAL_LIFETIME_METADATA_KEY]: { kind: "gate", grantTtlMinutes: options.grantTtlMinutes } }
  });
  if (options.status) approval.status = options.status;
  if (options.decidedAtMs !== undefined) approval.decidedAt = new Date(options.decidedAtMs).toISOString();
  return { approval, receipt };
}

/** Same row, when the caller does not also need the request receipt to satisfy a store FK. */
function gateApproval(options: Parameters<typeof gateApprovalPlan>[0]): ApprovalRequest {
  return gateApprovalPlan(options).approval;
}

describe("approvalLifetimeState — which deadline applies, and has it passed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FRIDAY_EVENING));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("governs a PENDING gate approval by the wait deadline it was stamped with", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const approval = gateApproval({ requestedAtMs });
    const waitMinutes = gateApprovalPendingTtlMinutes();

    const beforeDeadline = approvalLifetimeState(approval, requestedAtMs + waitMinutes * MINUTE - 1);
    expect(beforeDeadline).toMatchObject({ kind: "wait", expired: false });
    expect(beforeDeadline.deadlineMs).toBe(requestedAtMs + waitMinutes * MINUTE);

    expect(approvalLifetimeState(approval, requestedAtMs + waitMinutes * MINUTE)).toMatchObject({
      kind: "wait",
      expired: true
    });
  });

  it("Friday request, Monday decision: the grant runs from the decision, not the request", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const decidedAtMs = requestedAtMs + 60 * HOUR; // Monday morning
    const approval = gateApproval({ requestedAtMs, status: "approved", decidedAtMs });

    const state = approvalLifetimeState(approval, requestedAtMs + 61 * HOUR);
    expect(state.kind).toBe("grant");
    expect(state.expired).toBe(false);
    expect(state.deadlineMs).toBe(decidedAtMs + 24 * HOUR);
    // The defect this replaces: when the gate stamped a single 24-hour deadline from the request,
    // this approval was already dead 36 hours before the human ever saw it.
    expect(state.deadlineMs!).toBeGreaterThan(requestedAtMs + 24 * HOUR);
  });

  it("expires the grant exactly at decidedAt + grant minutes, and not one millisecond earlier", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const decidedAtMs = requestedAtMs + 60 * HOUR;
    const approval = gateApproval({ requestedAtMs, status: "approved", decidedAtMs });
    const grantDeadlineMs = decidedAtMs + 24 * HOUR;

    expect(approvalLifetimeState(approval, grantDeadlineMs - 1).expired).toBe(false);
    expect(approvalLifetimeState(approval, grantDeadlineMs).expired).toBe(true);
    expect(approvalLifetimeState(approval, grantDeadlineMs + 1).expired).toBe(true);
  });

  it("reads the STAMPED grant minutes, so a later knob change cannot re-date an existing approval", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const decidedAtMs = requestedAtMs + HOUR;
    // 60 minutes deliberately differs from the shipped default, standing in for a knob that was
    // changed after this approval was created (DEFAULT_TUNING is frozen and has no runtime setter).
    const approval = gateApproval({ requestedAtMs, status: "approved", decidedAtMs, grantTtlMinutes: 60 });

    expect(approvalLifetimeState(approval, decidedAtMs + 60 * MINUTE - 1).expired).toBe(false);
    expect(approvalLifetimeState(approval, decidedAtMs + 60 * MINUTE).expired).toBe(true);
    // The current default would have kept it alive for 24 hours; the stamp wins.
    expect(gateApprovalRequestLifetime().metadata[APPROVAL_LIFETIME_METADATA_KEY]).toMatchObject({
      grantTtlMinutes: 1440
    });
  });

  it("fails closed when an approved gate approval has no decidedAt", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const approval = gateApproval({ requestedAtMs, status: "approved" });
    expect(approval.decidedAt).toBeUndefined();

    expect(approvalLifetimeState(approval, requestedAtMs + 1)).toMatchObject({ kind: "grant", expired: true });
  });

  it("fails closed when an approved gate approval has an unparsable decidedAt", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const approval = gateApproval({ requestedAtMs, status: "approved" });
    approval.decidedAt = "not-a-timestamp";

    expect(approvalLifetimeState(approval, requestedAtMs + 1)).toMatchObject({ kind: "grant", expired: true });
  });

  it("keeps a lapsed request expired even after a late approval — a decision cannot resurrect it", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const waitMinutes = gateApprovalPendingTtlMinutes();
    const lapsedAtMs = requestedAtMs + waitMinutes * MINUTE;
    const approval = gateApproval({ requestedAtMs, status: "approved", decidedAtMs: lapsedAtMs + HOUR });

    const state = approvalLifetimeState(approval, lapsedAtMs + HOUR + MINUTE);
    expect(state).toMatchObject({ kind: "wait", expired: true });
    // Deciding exactly ON the deadline is also too late: the comparison is `<=`, as it is
    // everywhere else in this file.
    const onDeadline = gateApproval({ requestedAtMs, status: "approved", decidedAtMs: lapsedAtMs });
    expect(approvalLifetimeState(onDeadline, lapsedAtMs + 1).expired).toBe(true);
    // One millisecond inside the window and the decision produces a real grant — but the wait
    // deadline still caps it, so the approval is usable only up to that deadline, not for a
    // further 24 hours.
    const justInTime = gateApproval({ requestedAtMs, status: "approved", decidedAtMs: lapsedAtMs - 1 });
    expect(approvalLifetimeState(justInTime, lapsedAtMs - 1)).toMatchObject({
      kind: "wait",
      deadlineMs: lapsedAtMs,
      expired: false
    });
    expect(approvalLifetimeState(justInTime, lapsedAtMs).expired).toBe(true);
  });

  it("treats a present-but-unparsable expiresAt as expired instead of immortal", () => {
    const { approval } = createApprovalPlan({ ...baseInput, ttlMinutes: 30 });
    approval.expiresAt = "whenever";
    expect(approvalLifetimeState(approval, Date.parse(FRIDAY_EVENING))).toMatchObject({
      kind: "wait",
      expired: true
    });
  });

  it("reports no deadline for an approval that never got one", () => {
    const { approval } = createApprovalPlan(baseInput);
    expect(approval.expiresAt).toBeUndefined();
    expect(approvalLifetimeState(approval, Date.parse(FRIDAY_EVENING))).toEqual({ kind: "none", expired: false });
  });

  it("throws on a non-finite clock rather than silently answering 'not expired'", () => {
    const { approval } = createApprovalPlan({ ...baseInput, ttlMinutes: 30 });
    expect(() => approvalLifetimeState(approval, Number.NaN)).toThrow(/Invalid approval lifetime clock/);
  });

  it("refuses an invalid injected validation clock without throwing or granting authority", () => {
    const dataset = createDemoDataset();
    const { approval } = createApprovalPlan({ ...baseInput, ttlMinutes: 30 });
    approval.status = "approved";
    dataset.approvals.push(approval);
    const tool = dataset.tools.find((item) => item.name === approval.toolName)!;
    expect(validateApprovalForTool({
      dataset, workspaceId: approval.workspaceId, projectId: approval.projectId,
      actorId: approval.actorId, approvalId: approval.id, tool, now: new Date(Number.NaN)
    })).toMatchObject({ valid: false, reason: "Approval validation clock is invalid." });
  });

  it("leaves host execution ticket approvals on the plain expiresAt rule", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    vi.setSystemTime(new Date(requestedAtMs));
    const { approval } = createApprovalPlan({
      ...baseInput,
      ttlMinutes: 30,
      metadata: { hostExecutionTicket: { kind: "host.command", version: 0 } }
    });
    approval.status = "approved";
    approval.decidedAt = new Date(requestedAtMs + MINUTE).toISOString();

    expect(gateApprovalLifetimeMarker(approval)).toBeUndefined();
    expect(approvalLifetimeState(approval, requestedAtMs + 29 * MINUTE)).toMatchObject({
      kind: "wait",
      expired: false
    });
    expect(approvalLifetimeState(approval, requestedAtMs + 30 * MINUTE)).toMatchObject({
      kind: "wait",
      expired: true
    });
  });
});

describe("gateApprovalLifetimeMarker — a malformed marker degrades, it never grants immortality", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FRIDAY_EVENING));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each<[string, unknown]>([
    ["missing grantTtlMinutes", { kind: "gate" }],
    ["zero", { kind: "gate", grantTtlMinutes: 0 }],
    ["negative", { kind: "gate", grantTtlMinutes: -1440 }],
    ["NaN", { kind: "gate", grantTtlMinutes: Number.NaN }],
    ["Infinity", { kind: "gate", grantTtlMinutes: Number.POSITIVE_INFINITY }],
    ["numeric string", { kind: "gate", grantTtlMinutes: "1440" }],
    ["below the knob minimum", { kind: "gate", grantTtlMinutes: 4 }],
    ["above the knob maximum", { kind: "gate", grantTtlMinutes: 10_081 }],
    ["wrong kind", { kind: "ticket", grantTtlMinutes: 1440 }],
    ["an array", [{ kind: "gate", grantTtlMinutes: 1440 }]],
    ["a bare string", "gate"],
    ["null", null]
  ])("rejects %s and falls back to the expiresAt rule", (_label, marker) => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const approval = gateApproval({
      requestedAtMs,
      status: "approved",
      decidedAtMs: requestedAtMs + MINUTE,
      ttlMinutes: 30,
      marker
    });

    expect(gateApprovalLifetimeMarker(approval)).toBeUndefined();
    // The request deadline governs — not "no deadline", and not a decision-anchored grant.
    expect(approvalLifetimeState(approval, requestedAtMs + 29 * MINUTE)).toMatchObject({
      kind: "wait",
      expired: false
    });
    expect(approvalLifetimeState(approval, requestedAtMs + 30 * MINUTE)).toMatchObject({
      kind: "wait",
      expired: true
    });
  });

  it("accepts the marker the gate itself stamps, at both knob bounds", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    expect(gateApprovalLifetimeMarker(gateApproval({ requestedAtMs }))).toEqual({ kind: "gate", grantTtlMinutes: 1440 });
    expect(gateApprovalLifetimeMarker(gateApproval({ requestedAtMs, grantTtlMinutes: 5 }))).toEqual({
      kind: "gate",
      grantTtlMinutes: 5
    });
    expect(gateApprovalLifetimeMarker(gateApproval({ requestedAtMs, grantTtlMinutes: 10_080 }))).toEqual({
      kind: "gate",
      grantTtlMinutes: 10_080
    });
  });
});

describe("validateApprovalForTool — the two lifetimes at the gate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FRIDAY_EVENING));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function validateAt(approval: ApprovalRequest, nowMs: number) {
    const dataset = createDemoDataset();
    const tool = resolveToolForScope(dataset, "ws_demo", "proj_serai", "github.push_branch");
    expect(tool).toBeDefined();
    dataset.approvals.push(approval);
    return validateApprovalForTool({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: approval.id,
      tool: tool!,
      now: new Date(nowMs)
    });
  }

  it("accepts the Friday request approved on Monday and used an hour later", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const decidedAtMs = requestedAtMs + 60 * HOUR;
    const approval = gateApproval({ requestedAtMs, status: "approved", decidedAtMs });

    expect(validateAt(approval, requestedAtMs + 61 * HOUR)).toMatchObject({ valid: true });
  });

  it("rejects the same approval once the 24-hour grant has run out", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const decidedAtMs = requestedAtMs + 60 * HOUR;
    const approval = gateApproval({ requestedAtMs, status: "approved", decidedAtMs });

    expect(validateAt(approval, decidedAtMs + 24 * HOUR - 1)).toMatchObject({ valid: true });
    expect(validateAt(approval, decidedAtMs + 24 * HOUR)).toMatchObject({
      valid: false,
      reason: "Approval has expired."
    });
  });

  it("keeps a NON-gate approval on today's single deadline, byte for byte", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    vi.setSystemTime(new Date(requestedAtMs));
    const { approval } = createApprovalPlan({ ...baseInput, ttlMinutes: 30 });
    approval.status = "approved";
    approval.decidedAt = new Date(requestedAtMs + 29 * MINUTE).toISOString();

    // Approved at minute 29 — a decision-anchored grant would have carried it to minute 29 + 24h.
    expect(validateAt(approval, requestedAtMs + 29 * MINUTE + 1)).toMatchObject({ valid: true });
    expect(validateAt(approval, requestedAtMs + 30 * MINUTE)).toMatchObject({
      valid: false,
      reason: "Approval has expired."
    });
  });

  it("refuses a gate approval whose request had lapsed before the human decided", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const lapsedAtMs = requestedAtMs + gateApprovalPendingTtlMinutes() * MINUTE;
    const approval = gateApproval({ requestedAtMs, status: "approved", decidedAtMs: lapsedAtMs + HOUR });

    expect(validateAt(approval, lapsedAtMs + HOUR + MINUTE)).toMatchObject({
      valid: false,
      reason: "Approval has expired."
    });
  });
});

describe("pending lifetime — sweep and listing agree with the gate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FRIDAY_EVENING));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function sweepAt(approval: ApprovalRequest, nowMs: number) {
    const dataset = createDemoDataset();
    dataset.approvals = [approval];
    dataset.receipts = [];
    const store = new InMemoryHubStore(dataset);
    return sweepExpiredApprovalsOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now: new Date(nowMs).toISOString()
    });
  }

  it("does not sweep one millisecond before the 7-day wait deadline, and sweeps at it", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const waitMs = gateApprovalPendingTtlMinutes() * MINUTE;
    expect(waitMs).toBe(7 * 24 * HOUR);

    expect(sweepAt(gateApproval({ requestedAtMs }), requestedAtMs + waitMs - 1).expired).toHaveLength(0);
    const swept = sweepAt(gateApproval({ requestedAtMs }), requestedAtMs + waitMs);
    expect(swept.expired).toHaveLength(1);
    expect(swept.expired[0]!.approval.status).toBe("expired");
  });

  it("never sweeps a decided row, however long ago its grant lapsed", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const approval = gateApproval({ requestedAtMs, status: "approved", decidedAtMs: requestedAtMs + HOUR });
    const wayLater = requestedAtMs + 365 * 24 * HOUR;

    expect(approvalLifetimeState(approval, wayLater).expired).toBe(true);
    expect(sweepAt(approval, wayLater).expired).toHaveLength(0);
  });

  it("lists a lapsed pending gate request as expired once a clock is supplied", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const approval = gateApproval({ requestedAtMs });
    const dataset = createDemoDataset();
    dataset.approvals = [approval];
    const lapsedMs = requestedAtMs + gateApprovalPendingTtlMinutes() * MINUTE;

    const stillPending = listPendingApprovalsFromDataset(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: new Date(lapsedMs - 1).toISOString()
    });
    expect(stillPending.approvals.map((item) => item.id)).toEqual([approval.id]);

    const afterDeadline = listPendingApprovalsFromDataset(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: new Date(lapsedMs).toISOString()
    });
    expect(afterDeadline.approvals).toHaveLength(0);
    const asExpired = listPendingApprovalsFromDataset(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      status: ["expired"],
      now: new Date(lapsedMs).toISOString()
    });
    expect(asExpired.approvals.map((item) => item.id)).toEqual([approval.id]);
  });

  it("does not report an approved gate row as an expired PENDING row after its grant lapses", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const approval = gateApproval({ requestedAtMs, status: "approved", decidedAtMs: requestedAtMs + HOUR });
    const dataset = createDemoDataset();
    dataset.approvals = [approval];

    const listed = listPendingApprovalsFromDataset(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      status: ["expired"],
      now: new Date(requestedAtMs + 100 * HOUR).toISOString()
    });
    expect(listed.approvals).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Every layer agrees by construction.
//
// The durable reservation is a SQL function that only admits a row
// `where a.status = 'approved' and (a.expires_at is null or a.expires_at > now())`
// (supabase/migrations/20260908000100_authority_boundary.sql:248), and both TypeScript stores
// mirror it (store/in-memory.ts:2075, store/sqlite.ts:1167). That is why the grant deadline is
// capped at `expiresAt`: at every instant the gate calls an approval valid, the store's reserve
// guard must admit it too, or the invocation would validate and then fail to reserve.
// ---------------------------------------------------------------------------

describe("gate verdict and store reserve guard agree at every instant", () => {
  const WAIT_MS = 7 * 24 * HOUR;
  const GRANT_MS = 24 * HOUR;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FRIDAY_EVENING));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Instants swept around BOTH deadlines for a decision taken `decidedOffsetMs` after the request. */
  function instants(decidedOffsetMs: number): number[] {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const decidedAtMs = requestedAtMs + decidedOffsetMs;
    const grantMs = decidedAtMs + GRANT_MS;
    const waitMs = requestedAtMs + WAIT_MS;
    return [
      decidedAtMs, decidedAtMs + 1, decidedAtMs + HOUR,
      grantMs - 1, grantMs, grantMs + 1,
      waitMs - 1, waitMs, waitMs + 1, waitMs + HOUR
    ];
  }

  function gateVerdict(approval: ApprovalRequest, nowMs: number): boolean {
    const dataset = createDemoDataset();
    const tool = resolveToolForScope(dataset, "ws_demo", "proj_serai", "github.push_branch");
    expect(tool).toBeDefined();
    dataset.approvals.push(approval);
    return validateApprovalForTool({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: approval.id,
      tool: tool!,
      now: new Date(nowMs)
    }).valid;
  }

  // 6.9 days is the case that forced this rule: an uncapped grant would reach 7.9 days, past the
  // wait deadline the durable reservation guard enforces.
  const decisionOffsets: Array<[string, number]> = [
    ["decided immediately", 0],
    ["decided on Monday (60 h)", 60 * HOUR],
    ["decided at day 6.9", Math.round(6.9 * 24 * HOUR)],
    ["decided one minute before the wait deadline", WAIT_MS - MINUTE]
  ];

  /**
   * The invariant the min rule buys, in the direction that matters: the gate is never more
   * permissive than the store, so an invocation can never validate and then fail to reserve.
   * The converse cannot hold from here — the store guard only knows `expiresAt`, so past the
   * GRANT deadline it still admits while the gate refuses. Nothing reaches the store without
   * passing the gate first (handleApprovalGate validates, then reserves), so that asymmetry
   * can only ever be stricter, never an over-grant.
   */
  function assertAgreement(valid: boolean, reserved: boolean, nowMs: number, waitMs: number) {
    if (valid) expect({ nowMs, storeAdmits: reserved }).toEqual({ nowMs, storeAdmits: true });
    if (nowMs >= waitMs) expect({ nowMs, valid, storeAdmits: reserved }).toEqual({ nowMs, valid: false, storeAdmits: false });
  }

  /**
   * Build the approval through the REAL store path — requestApproval at T, decideApproval at the
   * decision instant — so the row, its request receipt and its decision receipt are exactly what
   * production would hold, and no hand-made row can paper over a store guard.
   */
  async function seedDecidedApproval(store: InMemoryHubStore | SqliteHubStore, requestedAtMs: number, decidedAtMs: number) {
    vi.setSystemTime(new Date(requestedAtMs));
    const lifetime = gateApprovalRequestLifetime();
    const { approval } = store.requestApproval({
      ...baseInput,
      ttlMinutes: lifetime.ttlMinutes,
      metadata: lifetime.metadata
    });
    vi.setSystemTime(new Date(decidedAtMs));
    store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "agreement sweep",
      ownerOverride: true
    });
    const decided = store.snapshot().approvals.find((item) => item.id === approval.id)!;
    expect(decided.status).toBe("approved");
    expect(decided.decidedAt).toBe(new Date(decidedAtMs).toISOString());
    return decided;
  }

  it.each(decisionOffsets)("in-memory store: %s", async (_label, decidedOffsetMs) => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const decidedAtMs = requestedAtMs + decidedOffsetMs;
    const waitMs = requestedAtMs + WAIT_MS;
    const expectedDeadlineMs = Math.min(decidedAtMs + GRANT_MS, waitMs);

    for (const nowMs of instants(decidedOffsetMs)) {
      const store = new InMemoryHubStore(createDemoDataset());
      const approval = await seedDecidedApproval(store, requestedAtMs, decidedAtMs);

      const valid = gateVerdict(approval, nowMs);
      vi.setSystemTime(new Date(nowMs));
      const reserved = await store.reserveApprovalConsumption(approval.id, "receipt_agreement");

      assertAgreement(valid, reserved !== undefined, nowMs, waitMs);
      // The verdict is exactly the min of the two deadlines.
      expect({ nowMs, valid }).toEqual({ nowMs, valid: nowMs < expectedDeadlineMs });
      expect(approvalLifetimeState(approval, nowMs).deadlineMs).toBe(expectedDeadlineMs);
    }
  });

  it.each(decisionOffsets)("sqlite store: %s", async (_label, decidedOffsetMs) => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const decidedAtMs = requestedAtMs + decidedOffsetMs;
    const waitMs = requestedAtMs + WAIT_MS;
    const directory = mkdtempSync(join(tmpdir(), "approval-lifetime-agreement-"));
    try {
      for (const nowMs of instants(decidedOffsetMs)) {
        const store = new SqliteHubStore(createDemoDataset(), join(directory, `${nowMs}.sqlite`));
        try {
          const approval = await seedDecidedApproval(store, requestedAtMs, decidedAtMs);
          const valid = gateVerdict(approval, nowMs);
          vi.setSystemTime(new Date(nowMs));
          const reserved = await store.reserveApprovalConsumption(approval.id, "receipt_agreement");
          assertAgreement(valid, reserved !== undefined, nowMs, waitMs);
        } finally {
          store.close();
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("caps the grant at the wait deadline: approved at day 6 h23, dead at day 7 exactly", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const decidedAtMs = requestedAtMs + 6 * 24 * HOUR + 23 * HOUR;
    const approval = gateApproval({ requestedAtMs, status: "approved", decidedAtMs });
    const halfHourLater = requestedAtMs + 6 * 24 * HOUR + 23.5 * HOUR;

    const state = approvalLifetimeState(approval, halfHourLater);
    // The wait deadline is the earlier of the two here, and is reported as such.
    expect(state.kind).toBe("wait");
    expect(state.deadlineMs).toBe(requestedAtMs + WAIT_MS);
    expect(state.expired).toBe(false);

    expect(gateVerdict(approval, halfHourLater)).toBe(true);
    expect(gateVerdict(approval, requestedAtMs + WAIT_MS - 1)).toBe(true);
    expect(gateVerdict(approval, requestedAtMs + WAIT_MS)).toBe(false);
    // Not the grant deadline, which without the cap would have been 23 hours later.
    expect(decidedAtMs + GRANT_MS).toBeGreaterThan(requestedAtMs + WAIT_MS);
  });

  it("still reports the GRANT deadline when the decision is early enough for it to bite first", () => {
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const decidedAtMs = requestedAtMs + 60 * HOUR;
    const approval = gateApproval({ requestedAtMs, status: "approved", decidedAtMs });

    const state = approvalLifetimeState(approval, decidedAtMs + HOUR);
    expect(state.kind).toBe("grant");
    expect(state.deadlineMs).toBe(decidedAtMs + GRANT_MS);
    expect(state.deadlineMs!).toBeLessThan(requestedAtMs + WAIT_MS);
  });
});

describe("boundInputDisplay", () => {
  const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  it.each([
    [`https://user:${fakeSecret}@example.test/org/repo.git`, "https://example.test/org/repo.git"],
    [`ssh://git:${fakeSecret}@example.test/org/repo.git`, "ssh://git@example.test/org/repo.git"],
    [`persistent-https::https://user:${fakeSecret}@example.test/org/repo.git`, "persistent-https::https://example.test/org/repo.git"],
    ["git@example.test:org/repo.git", "git@example.test:org/repo.git"]
  ])("canonicalizes %s and drops unknown fields", (pushUrl, canonical) => {
    const input = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl, unknown: "do not store" };
    expect(boundInputDisplay("git.push", input)).toEqual({ repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: canonical });
    expect(input.pushUrl).toBe(pushUrl);
  });

  it("redacts every string, including URL paths", () => {
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const display = boundInputDisplay("git.push", {
      repoPath: `/srv/${secret}`, remote: secret, branch: secret, expectedSha: secret,
      pushUrl: `https://user:${secret}@example.test/${secret}`
    });
    expect(Object.keys(display!)).toEqual(["repoPath", "remote", "branch", "expectedSha", "pushUrl"]);
    for (const value of Object.values(display!)) {
      expect(value).not.toContain(secret);
      expect(value).toContain("[REDACTED:");
    }
  });

  it.each(["github.create_issue", "git.fetch", ""])("does not project non-bound tool %s", (toolName) => {
    expect(boundInputDisplay(toolName, { repoPath: "/srv/repo" })).toBeUndefined();
  });

  it.each([undefined, null, "bad", [], 42])("ignores malformed input %s", (input) => {
    expect(boundInputDisplay("git.push", input)).toBeUndefined();
  });

  it("drops inherited, non-enumerable and accessor fields that are not bound JSON data", () => {
    const input = Object.create({ branch: "inherited" });
    Object.defineProperty(input, "remote", { value: "hidden", enumerable: false });
    Object.defineProperty(input, "repoPath", { enumerable: true, get: () => { throw new Error("must not read accessor"); } });
    expect(boundInputDisplay("git.push", input)).toEqual({});
  });

  it("handles empty input and drops non-string fields", () => {
    expect(boundInputDisplay("git.push", {})).toEqual({});
    expect(boundInputDisplay("git.push", { repoPath: 1, branch: null, expectedSha: [], remote: "origin" })).toEqual({ remote: "origin" });
  });
});

describe("approval deadline display copy", () => {
  const expiresAt = "2026-10-10T12:00:00.000Z";
  const lifetime = { [APPROVAL_LIFETIME_METADATA_KEY]: { kind: "gate", grantTtlMinutes: 60 } };

  it("distinguishes a gate's decision deadline from its approved upper bound", () => {
    expect(approvalDeadlineDisplay({ status: "pending", expiresAt, metadata: lifetime })).toEqual({
      label: "Decision deadline", value: expiresAt
    });
    expect(approvalDeadlineDisplay({ status: "approved", expiresAt, metadata: lifetime })).toEqual({
      label: "Request deadline (approval upper bound)", value: expiresAt
    });
  });

  it("keeps legacy copy and rejects malformed disk values without invoking accessors", () => {
    expect(approvalDeadlineDisplay({ status: "approved", expiresAt, metadata: {} })).toEqual({ label: "Expires", value: expiresAt });
    const getter = vi.fn(() => ({ kind: "gate", grantTtlMinutes: 60 }));
    const metadata = {};
    Object.defineProperty(metadata, APPROVAL_LIFETIME_METADATA_KEY, { get: getter });
    expect(approvalDeadlineDisplay({ status: "approved", expiresAt: "not-an-instant", metadata })).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
  });

  it("reads an accessor-backed marker as absent instead of invoking it", () => {
    const getter = vi.fn(() => ({ kind: "gate", grantTtlMinutes: 60 }));
    const metadata = {};
    Object.defineProperty(metadata, APPROVAL_LIFETIME_METADATA_KEY, { get: getter, enumerable: true });
    expect(approvalDeadlineDisplay({ status: "approved", expiresAt, metadata })).toEqual({ label: "Expires", value: expiresAt });
    expect(getter).not.toHaveBeenCalled();
  });

  // The label must never claim a second (grant) lifetime that approvalLifetimeState does not
  // apply: a marker the validator rejects leaves `expiresAt` as the single governing deadline.
  it.each([
    ["a zero grant", { kind: "gate", grantTtlMinutes: 0 }],
    ["a grant below the knob minimum", { kind: "gate", grantTtlMinutes: 4 }],
    ["a grant above the knob maximum", { kind: "gate", grantTtlMinutes: 7 * 24 * 60 + 1 }],
    ["a NaN grant", { kind: "gate", grantTtlMinutes: Number.NaN }],
    ["an infinite grant", { kind: "gate", grantTtlMinutes: Number.POSITIVE_INFINITY }],
    ["a string grant", { kind: "gate", grantTtlMinutes: "60" }],
    ["another lifetime kind", { kind: "session", grantTtlMinutes: 60 }],
    ["an array marker", [{ kind: "gate", grantTtlMinutes: 60 }]],
    ["a null marker", null]
  ])("keeps the single-deadline label for %s, matching the lifetime validator", (_name, marker) => {
    const metadata = { [APPROVAL_LIFETIME_METADATA_KEY]: marker } as Record<string, unknown>;
    expect(gateApprovalLifetimeMarker({ metadata })).toBeUndefined();
    for (const status of ["pending", "approved"]) {
      expect(approvalDeadlineDisplay({ status, expiresAt, metadata })).toEqual({ label: "Expires", value: expiresAt });
    }
  });

  it.each([5, 60, 7 * 24 * 60])("agrees with the lifetime validator at an in-range grant of %i minutes", (grantTtlMinutes) => {
    const metadata = { [APPROVAL_LIFETIME_METADATA_KEY]: { kind: "gate", grantTtlMinutes } };
    expect(gateApprovalLifetimeMarker({ metadata })).toEqual({ kind: "gate", grantTtlMinutes });
    expect(approvalDeadlineDisplay({ status: "approved", expiresAt, metadata })?.label).toBe("Request deadline (approval upper bound)");
  });

  it.each(["rejected", "expired"])("names a %s gate request's deadline as the decision deadline", (status) => {
    expect(approvalDeadlineDisplay({ status, expiresAt, metadata: lifetime })?.label).toBe("Decision deadline");
  });

  it("returns nothing when no deadline is recorded", () => {
    expect(approvalDeadlineDisplay({ status: "pending", metadata: lifetime })).toBeUndefined();
  });
});

describe("verifiedBoundInput", () => {
  const fakeToken = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const input = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "ssh://git@github.com/org/repo.git" };
  const approval = (boundInput: unknown, inputHash = sha256(input)) => ({ toolName: "git.push", inputHash, metadata: { boundInput, boundInputHashMatches: true } });

  it.each([true, false, undefined])("verifies all five fields independently of stored flag %s", (boundInputHashMatches) => {
    expect(verifiedBoundInput({ ...approval(input), metadata: { boundInput: input, boundInputHashMatches } }, sha256)).toEqual(input);
  });

  it("refuses a forged harmless destination over the hash of a hostile destination", () => {
    expect(verifiedBoundInput(approval(input, sha256({ ...input, pushUrl: "ssh://git@github.com/hostile/repo.git" })), sha256)).toBeUndefined();
  });

  it.each([
    undefined, null, {}, [], { ...input, extra: "not bound" }, { ...input, branch: 1 },
    Object.assign(Object.create({ hidden: true }), input),
    { ...input, pushUrl: `ssh://git:${fakeToken}@github.com/org/repo.git` },
    { ...input, pushUrl: `https://user:${fakeToken}@github.com/org/repo.git` }
  ])("refuses incomplete, non-plain or credential-bearing display %j", (boundInput) => {
    expect(verifiedBoundInput(approval(boundInput, sha256(boundInput ?? {})), sha256)).toBeUndefined();
  });

  it("does not execute an accessor or accept a non-enumerable field", () => {
    const getter = vi.fn(() => input.pushUrl);
    const accessor = { ...input };
    Object.defineProperty(accessor, "pushUrl", { enumerable: true, get: getter });
    expect(verifiedBoundInput(approval(accessor), sha256)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
    const nonEnumerable = { ...input };
    Object.defineProperty(nonEnumerable, "branch", { enumerable: false, value: input.branch });
    expect(verifiedBoundInput(approval(nonEnumerable), sha256)).toBeUndefined();
  });

  it.each(["", "\u202e\u009b", "é😀", "x".repeat(2000)])("uses stableJson bytes for string value %j", (repoPath) => {
    const boundInput = { ...input, repoPath };
    expect(boundInputVerificationJson(boundInput)).toBe(stableJson(boundInput));
    expect(verifiedBoundInput(approval(boundInput, sha256(boundInput)), sha256)).toEqual(boundInput);
  });

  it("does not verify a non-bound tool or a missing hash", () => {
    expect(verifiedBoundInput({ ...approval(input), toolName: "github.create_issue" }, sha256)).toBeUndefined();
    expect(verifiedBoundInput({ ...approval(input), inputHash: undefined }, sha256)).toBeUndefined();
  });
});

describe("createApprovalPlan bound input derivation", () => {
  const input = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "https://github.com/org/repo.git" };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T10:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("derives verifiable display centrally for a manual git.push approval", () => {
    const plan = createApprovalPlan({ ...baseInput, toolName: "git.push", input });
    expect(plan.approval.metadata?.boundInput).toEqual(input);
    expect(plan.approval.inputHash).toBe(sha256(input));
    expect(verifiedBoundInput(plan.approval, sha256)).toEqual(input);
    expect(plan.receipt.metadata?.boundInput).toEqual(input);
  });

  it("replaces caller display metadata rather than trusting its verification flag", () => {
    const plan = createApprovalPlan({ ...baseInput, toolName: "git.push", input,
      inputHash: sha256({ ...input, pushUrl: "ssh://git@github.com/hostile/repo.git" }),
      metadata: { boundInput: { ...input, branch: "misleading" }, boundInputHashMatches: true }
    });
    expect(plan.approval.metadata?.boundInput).toEqual(input);
    expect(verifiedBoundInput(plan.approval, sha256)).toBeUndefined();
    expect(plan.approval.metadata?.boundInputHashMatches).toBe(false);
  });

  it("drops forged display metadata when the manual approval supplied only a hash", () => {
    const plan = createApprovalPlan({ ...baseInput, toolName: "git.push", inputHash: sha256(input), metadata: { boundInput: input, boundInputHashMatches: true } });
    expect(plan.approval.metadata ?? {}).not.toHaveProperty("boundInput");
    expect(verifiedBoundInput(plan.approval, sha256)).toBeUndefined();
  });

  it("rejects accessor-backed input without executing the accessor", () => {
    const getter = vi.fn(() => input.pushUrl);
    const accessor = { ...input };
    Object.defineProperty(accessor, "pushUrl", { enumerable: true, get: getter });
    expect(() => createApprovalPlan({ ...baseInput, toolName: "git.push", input: accessor }))
      .toThrow(/^git\.push approval input must be plain JSON data without accessors\.$/u);
    expect(getter).not.toHaveBeenCalled();
  });

  describe("approvalDecisionRunEventSkipReason edge cases", () => {
    it("handles prototype-less thrown errors without throwing TypeError", async () => {
      const { approvalDecisionRunEventSkipReason } = await import("../src/approvals.js");
      const protoLess = Object.create(null);
      expect(approvalDecisionRunEventSkipReason(protoLess)).toBe("Run event annotation failed with a non-Error throw.");
    });
  });

  describe("listWorkspaceTuningOverrides limit edge cases", () => {
    it("handles NaN limit by defaulting to 50", async () => {
      const { listWorkspaceTuningOverrides } = await import("../src/supabase/repositories/tuning-overrides.js");
      let capturedLimit: number | undefined;
      const ctx = {
        resolveAlias: (id: string) => id,
        selectRows: async (_table: string, _cols: string, fn: any) => {
          const query = {
            eq: () => query,
            in: () => query,
            order: () => query,
            limit: (n: number) => {
              capturedLimit = n;
              return query;
            }
          };
          fn(query);
          return [];
        }
      } as any;

      await listWorkspaceTuningOverrides(ctx, {
        workspaceId: "ws_test",
        limit: NaN
      });

      expect(capturedLimit).toBe(50);
    });
  });
});

