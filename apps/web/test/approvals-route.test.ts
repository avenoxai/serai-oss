// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import React from "react";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "react-dom/server";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as decideApproval } from "../app/api/approvals/[id]/decision/route";
import { ApprovalDetail, type ApprovalDetailRow } from "../app/app/approvals/approval-detail";
import {
  ApprovalDecisionControlsView,
  approvalOwnerOverrideCause,
  isApprovalSeparationOfDutiesError,
  submitApprovalDecision
} from "../app/app/approvals/approval-decision-controls";
import { getApprovalsDashboard } from "../lib/dao/dashboard";
import { resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

function jsonReq(body: unknown): NextRequest {
  return new Request("http://test.local/api/approvals/approval_github_push/decision", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }) as NextRequest;
}

describe("apps/web approval decisions", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    // The demo approval's request lifetime ended on 2026-05-19, and a lapsed pending approval can
    // no longer be granted (B-C3-LAPSED-APPROVAL-DECISION): decide it while it is still live.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-18T12:00:00.000Z"));
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("web approve persists across refresh", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-approval-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const response = await decideApproval(jsonReq({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        decision: "approve",
        decidedBy: "user_spoofed",
        reason: "Approved in web test.",
        ownerOverride: true
      }), { params: Promise.resolve({ id: "approval_github_push" }) });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.approval.decidedBy).toBe("user_avenox");

      const refreshed = await getApprovalsDashboard({ projectId: "proj_serai" });
      expect(refreshed.kind).toBe("demo");
      if (refreshed.kind !== "demo") throw new Error("expected demo dashboard");
      expect(refreshed.data).toHaveProperty("viewerCanDecide", true);
      const approval = refreshed.data.approvals.find((item) => item.id === "approval_github_push");
      expect(approval?.status).toBe("approved");
      expect(approval?.decisionReceiptId).toBeTruthy();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("web deny persists across refresh", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-denial-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const response = await decideApproval(jsonReq({
        workspaceId: "ws_demo",
        projectId: null,
        actorId: "agent_claude_code",
        decision: "deny",
        reason: "Denied in web test.",
        ownerOverride: true
      }), { params: Promise.resolve({ id: "approval_smartlead" }) });
      expect(response.status).toBe(200);

      const refreshed = await getApprovalsDashboard();
      expect(refreshed.kind).toBe("demo");
      if (refreshed.kind !== "demo") throw new Error("expected demo dashboard");
      const approval = refreshed.data.approvals.find((item) => item.id === "approval_smartlead");
      expect(approval?.status).toBe("rejected");
      expect(approval?.decisionReason).toBe("Denied in web test.");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // JSON null is valid JSON, so it passes the bounded reader. Reading it as an empty body must
  // reach the decision check: the catch answers any Error with 400 and its message, so a field
  // read on null used to hand the client the raw TypeError text instead.
  it.each([
    ["a null", null],
    ["an array", ["approve"]],
    ["a string", "approve"],
    ["a number", 7]
  ])("answers %s body with the decision message and leaves the approval pending", async (_label, value) => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-approval-body-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const response = await decideApproval(jsonReq(value), { params: Promise.resolve({ id: "approval_github_push" }) });
      const body = await response.json();

      expect(JSON.stringify(body)).not.toContain("Cannot read properties");
      expect({ status: response.status, body }).toEqual({ status: 400, body: { error: "decision must be approve or deny." } });
      const refreshed = await getApprovalsDashboard({ projectId: "proj_serai" });
      if (refreshed.kind !== "demo") throw new Error("expected demo dashboard");
      expect(refreshed.data.approvals.find((item) => item.id === "approval_github_push")?.status).toBe("pending");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks a self-approval through the web route when no owner override is supplied", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-sod-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      // approval_github_push was requested by agent_codex (owned by user_avenox); deciding it as a
      // user_avenox-owned seat without ownerOverride is a self-approval and must be refused.
      const response = await decideApproval(jsonReq({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        decision: "approve",
        reason: "self-approval without override"
      }), { params: Promise.resolve({ id: "approval_github_push" }) });
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toMatch(/Separation of duties/);

      const refreshed = await getApprovalsDashboard({ projectId: "proj_serai" });
      if (refreshed.kind !== "demo") throw new Error("expected demo dashboard");
      const approval = refreshed.data.approvals.find((item) => item.id === "approval_github_push");
      expect(approval?.status).toBe("pending");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("allows an explicit same-owner override and records it on the decision receipt", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-sod-override-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const response = await decideApproval(jsonReq({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        decision: "approve",
        reason: "explicit owner override",
        ownerOverride: true
      }), { params: Promise.resolve({ id: "approval_github_push" }) });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.approval.status).toBe("approved");
      expect(body.receipt.metadata?.selfApprovalOverride).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("never sends the override on the first attempt and sends it only after confirmation", async () => {
    const request = {
      approvalId: "approval_same_owner",
      workspaceId: "workspace_test",
      projectId: "project_test",
      actorId: "actor_test",
      decision: "approved" as const,
      toolName: "hub.write",
      reason: "  Reviewed the full inspection trace.  "
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: "Separation of duties: this user owns the requesting actor."
      }), {
        status: 400,
        headers: { "content-type": "application/json" }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ approval: { status: "approved" } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      }));

    const first = await submitApprovalDecision(request, fetchImpl);
    expect(first).toEqual({
      ok: false,
      error: "Separation of duties: this user owns the requesting actor."
    });
    expect(first.ok || isApprovalSeparationOfDutiesError(first.error)).toBe(true);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({
      reason: "Reviewed the full inspection trace."
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).not.toHaveProperty("ownerOverride");

    await expect(submitApprovalDecision({ ...request, ownerOverride: true }, fetchImpl)).resolves.toEqual({
      ok: true,
      status: "approved",
      // A response with no warnings still reports the empty list, so callers never read undefined.
      warnings: []
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toMatchObject({
      reason: "Reviewed the full inspection trace.",
      ownerOverride: true
    });
  });

  it.each([
    ["approved", "Approved hub.write from web queue."],
    ["rejected", "Denied hub.write from web queue."]
  ] as const)("keeps the default %s reason when the optional note is empty", async (decision, expectedReason) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ approval: { status: decision } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    await submitApprovalDecision({
      approvalId: "approval_default_reason",
      workspaceId: "workspace_test",
      decision,
      toolName: "hub.write",
      reason: "   "
    }, fetchImpl);

    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({
      reason: expectedReason
    });
  });

  it.each([
    [
      "approved",
      "owned-actor",
      "You own the agent that requested this. Approve anyway as owner override (recorded on the receipt)."
    ],
    [
      "rejected",
      "unresolvable-actor",
      "The requesting actor cannot be resolved, so an independent decision cannot be confirmed. Deny anyway as owner override (recorded on the receipt)."
    ]
  ] as const)("renders an explicit %s %s owner-override confirmation", (decision, cause, expectedCopy) => {
    const html = renderToString(React.createElement(ApprovalDecisionControlsView, {
      status: "pending",
      canDecide: true,
      ownerOverrideDecision: decision,
      ownerOverrideCause: cause,
      onApprove: () => undefined,
      onDeny: () => undefined,
      onConfirmOwnerOverride: () => undefined,
      onCancelOwnerOverride: () => undefined
    }));

    expect(html).toContain(expectedCopy);
    expect(html).toContain("Cancel");
  });

  it("classifies unresolvable and owned-actor separation-of-duties failures", () => {
    expect(approvalOwnerOverrideCause(
      "Separation of duties: the actor that requested approval approval_1 cannot be resolved, so the decision cannot be confirmed as independent."
    )).toBe("unresolvable-actor");
    expect(approvalOwnerOverrideCause(
      "Separation of duties: user user_1 owns the actor that requested approval approval_1."
    )).toBe("owned-actor");
    expect(approvalOwnerOverrideCause("Approval decision failed.")).toBeUndefined();
  });

  it("shows non-privileged seats status text instead of decision inputs or buttons", () => {
    const html = renderToString(React.createElement(ApprovalDecisionControlsView, {
      status: "pending",
      canDecide: false,
      onApprove: () => undefined,
      onDeny: () => undefined
    }));

    expect(html).toContain("Pending");
    expect(html).toContain("Only an owner or admin seat can decide approval requests.");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<input");
  });

  it("approval decision controls render resolved and pending states", () => {
    const pending = renderToString(React.createElement(ApprovalDecisionControlsView, {
      status: "pending",
      canDecide: true,
      onApprove: () => undefined,
      onDeny: () => undefined
    }));
    const approved = renderToString(React.createElement(ApprovalDecisionControlsView, {
      status: "approved",
      canDecide: true,
      onApprove: () => undefined,
      onDeny: () => undefined
    }));

    expect(pending).toContain("Approve");
    expect(pending).toContain("Deny");
    expect(approved).toContain("Approved");
  });

  it("renders the full approval inspection, receipt, policy/mode, and expiry trace", () => {
    const approval: ApprovalDetailRow = {
      id: "approval_trace",
      workspaceId: "workspace_test",
      projectId: "project_test",
      actorId: "agent_test",
      toolName: "hub.write",
      agentDisplayName: "Test agent",
      riskLevel: "write",
      status: "pending",
      surface: "codex",
      sessionId: "session_trace",
      runId: "run_trace",
      reason: "Policy requires review. (active mode: safe)",
      requestHash: "request_hash_trace",
      inputHash: "input_hash_trace",
      policyDecisionEventId: "policy_event_trace",
      policyReason: "Cedar policy decision recorded before the approval gate.",
      expiresAt: "2026-07-24T14:00:00.000Z",
      requestedAt: "2026-07-24T13:00:00.000Z",
      requestReceiptId: "receipt_request_trace",
      decisionReceiptId: "receipt_decision_trace",
      consumedReceiptId: "receipt_consumed_trace",
      inspectionSummary: { recommendedAction: "needs_approval", maxSeverity: "high", resultCount: 2 },
      inspectionReasons: [
        {
          inspector: "credential_exposure",
          severity: "high",
          signal: "needs_approval",
          confidence: 0.97,
          reason: "Credential-shaped input was detected.",
          redactedEvidence: ["token_[redacted]"],
          remediationHint: "Move the credential to a vault reference."
        },
        {
          inspector: "egress",
          severity: "medium",
          signal: "needs_approval",
          confidence: 0.82,
          reason: "The destination is not allowlisted.",
          redactedEvidence: ["https://example.invalid"],
          remediationHint: "Use an approved connector."
        }
      ],
      requestedMinAgo: 1
    };

    const html = renderToString(React.createElement(ApprovalDetail, { approval }));

    expect(html).toContain("Expires");

    for (const expected of [
      "credential_exposure",
      "Credential-shaped input was detected.",
      "0.97 (97%)",
      "token_[redacted]",
      "Move the credential to a vault reference.",
      "egress",
      "The destination is not allowlisted.",
      "0.82 (82%)",
      "https://example.invalid",
      "Use an approved connector.",
      "receipt_request_trace",
      "receipt_decision_trace",
      "receipt_consumed_trace",
      "policy_event_trace",
      "safe",
      "2026-07-24T14:00:00.000Z"
    ]) {
      expect(html).toContain(expected);
    }

    // The dashboard row carries the validated marker as `lifetime`; its `metadata` is the
    // bound-input projection and never holds the marker.
    const lifetime = { kind: "gate" as const, grantTtlMinutes: 60 };
    const gateHtml = renderToString(React.createElement(ApprovalDetail, {
      approval: { ...approval, status: "approved", lifetime }
    }));
    expect(gateHtml).toContain("Request deadline (approval upper bound)");
    expect(gateHtml).not.toContain(">Expires<");

    const pendingGateHtml = renderToString(React.createElement(ApprovalDetail, {
      approval: { ...approval, status: "pending", lifetime }
    }));
    expect(pendingGateHtml).toContain("Decision deadline");
    expect(pendingGateHtml).not.toContain(">Expires<");
    expect(pendingGateHtml).not.toContain("upper bound");
  });
});

describe("POST /api/approvals/[id]/decision with a non-string body scope", () => {
  const original: Record<string, string | undefined> = {};
  let tempDir: string;
  const decide = (scope: Record<string, unknown>) =>
    decideApproval(jsonReq({
      actorId: "agent_codex",
      decision: "approve",
      reason: "typed scope probe",
      ownerOverride: true,
      ...scope
    }), { params: Promise.resolve({ id: "approval_github_push" }) });
  const statusAfter = async () => {
    const refreshed = await getApprovalsDashboard({ projectId: "proj_serai" });
    if (refreshed.kind !== "demo") throw new Error("expected demo dashboard");
    return refreshed.data.approvals.find((item) => item.id === "approval_github_push")?.status;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-18T12:00:00.000Z"));
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = mkdtempSync(join(tmpdir(), "serai-web-approval-scope-"));
    process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(tempDir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  // Read as absent, these values let the DAO resolve the default workspace and project, where
  // the approval exists: the decision would be recorded (200, approved).
  it.each([
    [{ workspaceId: 7, projectId: "proj_serai" }, "Workspace scope must be a string."],
    [{ workspaceId: ["ws_demo"], projectId: "proj_serai" }, "Workspace scope must be a string."],
    [{ workspaceId: "ws_demo", projectId: { id: "proj_serai" } }, "Project scope must be a string."]
  ] as const)("refuses %j with 400 and leaves the approval pending", async (scope, error) => {
    const response = await decide(scope);

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error } });
    expect(await statusAfter()).toBe("pending");
  });

  it("still reads a null workspaceId as absent and decides in the default workspace", async () => {
    const response = await decide({ workspaceId: null, projectId: "proj_serai" });

    expect(response.status).toBe(200);
    expect(await statusAfter()).toBe("approved");
  });
});
