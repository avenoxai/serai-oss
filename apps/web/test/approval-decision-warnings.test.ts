// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { vi } from "vitest";
import React from "react";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "react-dom/server";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APPROVAL_DECISION_RUN_EVENT_SKIP_KEY, type ApprovalRequest, type ToolCallReceipt } from "@serai/core";
import { POST as decideApproval } from "../app/api/approvals/[id]/decision/route";
import { approvalDecisionWarningList, approvalDecisionWarningSummary } from "../lib/approval-decision-copy";
import {
  ApprovalDecisionControlsView,
  submitApprovalDecision
} from "../app/app/approvals/approval-decision-controls";
import { approvalDecisionWarnings } from "../lib/dao/approvals";
import { resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

function approval(metadata?: Record<string, unknown>): ApprovalRequest {
  return {
    id: "approval_github_push",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: "github.push_branch",
    reason: "Ship the branch.",
    riskLevel: "write",
    status: "approved",
    requestedAt: "2026-05-19T08:00:00.000Z",
    metadata
  };
}

function receipt(metadata: Record<string, unknown>): ToolCallReceipt {
  return {
    id: "receipt_decision",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_admin",
    toolName: "hub_decide_approval",
    riskLevel: "write",
    status: "executed",
    inputHash: "hash_decision_input",
    startedAt: "2026-05-19T08:00:00.000Z",
    completedAt: "2026-05-19T08:00:00.000Z",
    receiptHash: "hash_decision",
    metadata
  };
}

describe("approvalDecisionWarnings", () => {
  it("is empty when every annotation was applied", () => {
    expect(approvalDecisionWarnings(approval(), receipt({ decidedBy: "user_admin" }))).toEqual([]);
  });

  it("reports a session binding the decider could not apply (B134)", () => {
    const warnings = approvalDecisionWarnings(
      approval(),
      receipt({ sessionBindingSkipped: "cross-actor-session", requesterSessionId: "session_skeleton" })
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("session_skeleton");
    expect(warnings[0]).toContain("cross-actor-session");
    expect(warnings[0]).toContain("The decision itself was recorded.");
  });

  it("reports a run-timeline event that was not applied (A139)", () => {
    const warnings = approvalDecisionWarnings(
      approval({ [APPROVAL_DECISION_RUN_EVENT_SKIP_KEY]: "Run run_approval_demo is already succeeded; cannot append ApprovalDecided." }),
      receipt({})
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("its run-timeline event was not applied");
    expect(warnings[0]).toContain("Run run_approval_demo is already succeeded");
  });

  it("reports both skipped annotations together", () => {
    expect(approvalDecisionWarnings(
      approval({ [APPROVAL_DECISION_RUN_EVENT_SKIP_KEY]: "run refused" }),
      receipt({ sessionBindingSkipped: "cross-project-session", requesterSessionId: "session_skeleton" })
    )).toHaveLength(2);
  });

  it("ignores non-string metadata rather than fabricating a warning", () => {
    expect(approvalDecisionWarnings(
      approval({ [APPROVAL_DECISION_RUN_EVENT_SKIP_KEY]: { nested: true } }),
      receipt({ sessionBindingSkipped: 7 })
    )).toEqual([]);
  });

  it("names the session as unknown when the reason survived but the id did not", () => {
    const warnings = approvalDecisionWarnings(approval(), receipt({ sessionBindingSkipped: "cross-actor-session" }));
    expect(warnings[0]).toContain("(unknown)");
  });
});

describe("approvalDecisionWarningList", () => {
  it("keeps only non-blank strings", () => {
    expect(approvalDecisionWarningList(["a", "", "  ", 7, null, { b: 1 }, "b"])).toEqual(["a", "b"]);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a string", "not an array"],
    ["an object", { warnings: ["a"] }]
  ])("returns an empty list for %s", (_label, value) => {
    expect(approvalDecisionWarningList(value)).toEqual([]);
  });
});

describe("approvalDecisionWarningSummary", () => {
  it("is undefined when there is nothing to report", () => {
    expect(approvalDecisionWarningSummary("approved", [])).toBeUndefined();
  });

  it.each([
    ["approved", "Approved with 1 warning: only one."],
    ["rejected", "Denied with 1 warning: only one."],
    ["pending", "Decided with 1 warning: only one."],
    ["expired", "Decided with 1 warning: only one."]
  ] as const)("leads with the %s outcome", (status, expected) => {
    expect(approvalDecisionWarningSummary(status, ["only one."])).toBe(expected);
  });

  it("pluralizes and joins several warnings", () => {
    expect(approvalDecisionWarningSummary("approved", ["first.", "second."]))
      .toBe("Approved with 2 warnings: first. second.");
  });
});

describe("ApprovalDecisionControlsView warnings line", () => {
  const baseProps = {
    status: "approved" as const,
    canDecide: true,
    onApprove: () => {},
    onDeny: () => {}
  };

  it("renders byte-identically to the no-prop form when there are no warnings", () => {
    const withEmpty = renderToString(React.createElement(ApprovalDecisionControlsView, { ...baseProps, warnings: [] }));
    const withoutProp = renderToString(React.createElement(ApprovalDecisionControlsView, baseProps));
    expect(withEmpty).toBe(withoutProp);
    expect(withEmpty).not.toMatch(/warning/i);
  });

  it("renders the muted summary line once a warning is present", () => {
    const html = renderToString(React.createElement(ApprovalDecisionControlsView, {
      ...baseProps,
      warnings: ["The decision was recorded, but its run-timeline event was not applied: run refused"]
    }));
    expect(html).toContain("Approved with 1 warning:");
    expect(html).toContain("its run-timeline event was not applied");
    expect(html).toContain("text-xs text-muted-foreground");
    expect(html).toContain('role="status"');
  });

  it("keeps the decision buttons alongside the warning rather than replacing them", () => {
    const html = renderToString(React.createElement(ApprovalDecisionControlsView, {
      ...baseProps,
      warnings: ["first.", "second."]
    }));
    expect(html).toContain("Approved with 2 warnings:");
    expect(html).toContain("Approved");
    expect(html).toContain("Deny");
  });

  it("says nothing about warnings on a seat that cannot decide", () => {
    const html = renderToString(React.createElement(ApprovalDecisionControlsView, {
      ...baseProps,
      canDecide: false,
      warnings: ["never surfaced here."]
    }));
    expect(html).toMatch(/Only an owner or admin seat can decide approval requests\./);
    expect(html).not.toMatch(/never surfaced here/);
  });
});

describe("submitApprovalDecision warnings passthrough", () => {
  const input = {
    approvalId: "approval_github_push",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    decision: "approved" as const,
    toolName: "github.push_branch"
  };

  function fetchReturning(body: unknown, ok = true): typeof globalThis.fetch {
    return (async () => new Response(JSON.stringify(body), {
      status: ok ? 200 : 400,
      headers: { "content-type": "application/json" }
    })) as unknown as typeof globalThis.fetch;
  }

  it("carries the API warnings through to the caller", async () => {
    const result = await submitApprovalDecision(input, fetchReturning({
      approval: { status: "approved" },
      warnings: ["skipped one."]
    }));
    expect(result).toEqual({ ok: true, status: "approved", warnings: ["skipped one."] });
  });

  it("reports an empty list when the API sends no warnings", async () => {
    const result = await submitApprovalDecision(input, fetchReturning({ approval: { status: "approved" } }));
    expect(result).toEqual({ ok: true, status: "approved", warnings: [] });
  });

  it("drops malformed warning entries instead of rendering them", async () => {
    const result = await submitApprovalDecision(input, fetchReturning({
      approval: { status: "approved" },
      warnings: ["kept.", 5, null, ""]
    }));
    expect(result).toEqual({ ok: true, status: "approved", warnings: ["kept."] });
  });

  it("still returns the error branch untouched on a failed decision", async () => {
    const result = await submitApprovalDecision(input, fetchReturning({ error: "nope." }, false));
    expect(result).toEqual({ ok: false, error: "nope." });
  });
});

describe("POST /api/approvals/[id]/decision", () => {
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

  it("returns an explicit empty warnings list when the decision applied everything", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-approval-warnings-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const request = new Request("http://test.local/api/approvals/approval_github_push/decision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          decision: "approve",
          reason: "Approved in web test.",
          ownerOverride: true
        })
      }) as NextRequest;

      const response = await decideApproval(request, { params: Promise.resolve({ id: "approval_github_push" }) });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.approval.status).toBe("approved");
      expect(body.warnings).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
