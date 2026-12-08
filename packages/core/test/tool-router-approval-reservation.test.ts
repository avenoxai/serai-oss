import { describe, expect, it } from "vitest";
import type { HubStore } from "../src/store.js";
import {
  inspectionApprovalDetails,
  inspectionApprovalMetadata,
  releaseApprovalReservation,
  reserveApprovalConsumption
} from "../src/tool-router/approval-reservation.js";
import type { ApprovalRequest, ToolInspectionResult, ToolInspectionTrace } from "../src/types.js";

const approval = { id: "approval_test" } as ApprovalRequest;

function inspectionResult(overrides: Partial<ToolInspectionResult>): ToolInspectionResult {
  return {
    id: "inspection_result_test",
    inspector: "credential_exposure",
    severity: "high",
    confidence: 0.9,
    reason: "Raw credential-like token in input",
    redactedEvidence: ["sk-FAKE_TEST_TOKEN_[redacted]"],
    signal: "needs_approval",
    remediationHint: "Move the token to a vault reference.",
    createdAt: "2026-07-05T02:00:00.000Z",
    ...overrides
  };
}

function inspectionTrace(results: ToolInspectionResult[]): ToolInspectionTrace {
  return {
    id: "inspection_trace_test",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    toolName: "github.push_branch",
    inputHash: "hash_input",
    results,
    summary: {
      maxSeverity: results.some((result) => result.severity === "critical") ? "critical" : "high",
      recommendedAction: results.some((result) => result.signal === "block") ? "block" : "needs_approval",
      resultCount: results.length,
      hasCredentialExposure: results.some((result) => result.inspector === "credential_exposure"),
      hasUnknownEgress: results.some((result) => result.inspector === "egress"),
      hasDestructiveShell: results.some((result) => result.inspector === "destructive_shell"),
      hasPromptInjection: results.some((result) => result.inspector === "prompt_injection"),
      hasRepetition: results.some((result) => result.inspector === "repetition"),
      hasInspectorError: results.some((result) => result.inspector === "inspector_error"),
      hasGitHistory: false
    },
    createdAt: "2026-07-05T02:00:00.000Z"
  };
}

describe("approval reservation helpers", () => {
  it("prefers atomic reservation ports when the store exposes them", async () => {
    const calls: string[] = [];
    const store = {
      reserveApprovalConsumption: async (approvalId: string, reservationId: string) => {
        calls.push(`reserve:${approvalId}:${reservationId}`);
        return approval;
      },
      consumeApproval: () => {
        calls.push("consume-fallback");
        return undefined;
      },
      releaseApprovalConsumptionReservation: async (approvalId: string, reservationId: string) => {
        calls.push(`release-reservation:${approvalId}:${reservationId}`);
        return approval;
      },
      releaseApprovalConsumption: () => {
        calls.push("release-fallback");
        return undefined;
      }
    } as unknown as HubStore;

    await expect(reserveApprovalConsumption(store, "approval_1", "reservation_1")).resolves.toBe(approval);
    await expect(releaseApprovalReservation(store, "approval_1", "reservation_1")).resolves.toBe(approval);
    expect(calls).toEqual(["reserve:approval_1:reservation_1", "release-reservation:approval_1:reservation_1"]);
  });

  it("falls back to legacy consume/release ports when atomic reservation ports are absent", async () => {
    const calls: string[] = [];
    const store = {
      consumeApproval: (approvalId: string, receiptId: string) => {
        calls.push(`consume:${approvalId}:${receiptId}`);
        return approval;
      },
      releaseApprovalConsumption: (approvalId: string, receiptId: string) => {
        calls.push(`release:${approvalId}:${receiptId}`);
        return approval;
      }
    } as unknown as HubStore;

    await expect(reserveApprovalConsumption(store, "approval_2", "receipt_2")).resolves.toBe(approval);
    await expect(releaseApprovalReservation(store, "approval_2", "receipt_2")).resolves.toBe(approval);
    expect(calls).toEqual(["consume:approval_2:receipt_2", "release:approval_2:receipt_2"]);
  });

  it("formats inspection approval details and preserves remediation hints in approval metadata", () => {
    const trace = inspectionTrace([
      inspectionResult({ id: "inspection_result_1" }),
      inspectionResult({
        id: "inspection_result_2",
        inspector: "egress",
        severity: "critical",
        confidence: 0.8,
        reason: "Unknown external host",
        redactedEvidence: ["https://example.invalid"],
        signal: "block",
        remediationHint: "Use an approved connector."
      })
    ]);

    expect(inspectionApprovalDetails(inspectionTrace([]))).toBeUndefined();
    expect(inspectionApprovalDetails(trace)).toBe(
      "credential_exposure: Raw credential-like token in input [needs_approval/high]\n" +
      "egress: Unknown external host [block/critical]"
    );

    expect(inspectionApprovalMetadata(trace)).toMatchObject({
      inspectionTraceId: "inspection_trace_test",
      inspectionRecommendedAction: "block",
      inspectionMaxSeverity: "critical",
      inspectionResultCount: 2,
      inspectionTrace: {
        id: "inspection_trace_test",
        summary: trace.summary,
        results: [
          {
            inspector: "credential_exposure",
            severity: "high",
            confidence: 0.9,
            reason: "Raw credential-like token in input",
            redactedEvidence: ["sk-FAKE_TEST_TOKEN_[redacted]"],
            signal: "needs_approval",
            remediationHint: "Move the token to a vault reference."
          },
          {
            inspector: "egress",
            severity: "critical",
            confidence: 0.8,
            reason: "Unknown external host",
            redactedEvidence: ["https://example.invalid"],
            signal: "block",
            remediationHint: "Use an approved connector."
          }
        ]
      }
    });
  });
});
