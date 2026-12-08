import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, evaluateHookEvent } from "@serai/core";
import {
  APPROVAL_MIRROR_FRESHNESS_BOUND_MS,
  datasetWithTrustworthyMirrorApprovals,
  isApprovalMirrorFresh,
  mirrorApprovalsReadAt
} from "../src/harness-staleness.js";

describe("UserPromptSubmit mirror approval freshness", () => {
  const now = new Date("2026-07-11T12:00:00.000Z");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function evaluateFromMirror(syncedAt: string) {
    const dataset = createDemoDataset();
    dataset.approvals = [{
      id: "approval_phantom_or_real",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      riskLevel: "write",
      reason: "Old enough to exceed the pending-staleness TTL.",
      status: "pending",
      requestedAt: "2026-07-11T10:00:00.000Z"
    }];
    dataset.delegationMessages = [];

    return evaluateHookEvent(
      datasetWithTrustworthyMirrorApprovals(dataset, syncedAt),
      {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_skeleton",
        task: "continue the current lane",
        eventName: "UserPromptSubmit"
      }
    );
  }

  function evaluateTerminalHubStateAgainstPendingMirror(
    hubStatus: "approved" | "rejected" | "expired",
    syncedAt: string
  ) {
    const hubDataset = createDemoDataset();
    hubDataset.approvals = [{
      id: "approval_resolved_on_hub",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      riskLevel: "write",
      reason: `Resolved on the hub as ${hubStatus}.`,
      status: hubStatus,
      requestedAt: "2026-07-11T10:00:00.000Z"
    }];
    const mirroredPending = {
      ...hubDataset.approvals[0]!,
      reason: "The exact mirror snapshot still carries pending.",
      status: "pending" as const
    };

    return evaluateHookEvent(
      datasetWithTrustworthyMirrorApprovals(
        { ...hubDataset, approvals: [mirroredPending], delegationMessages: [] },
        syncedAt
      ),
      {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_skeleton",
        task: "continue the current lane",
        eventName: "UserPromptSubmit"
      }
    );
  }

  it("suppresses phantom pending approvals from a stale mirror", () => {
    const result = evaluateFromMirror(
      new Date(now.getTime() - APPROVAL_MIRROR_FRESHNESS_BOUND_MS - 1).toISOString()
    );

    expect(result.event.metadata?.agedPendingApprovals).toBe(0);
    expect(result.event.metadata?.additionalContext ?? "").not.toContain("pending approval");
  });

  it("renders real pending approvals from a fresh mirror", () => {
    const result = evaluateFromMirror(now.toISOString());

    expect(result.event.metadata?.agedPendingApprovals).toBe(1);
    expect(result.event.metadata?.additionalContext).toContain("1 pending approval(s) aged past TTL");
  });

  it("treats the freshness bound as fresh and anything older as stale", () => {
    const atBoundary = evaluateFromMirror(
      new Date(now.getTime() - APPROVAL_MIRROR_FRESHNESS_BOUND_MS).toISOString()
    );
    const pastBoundary = evaluateFromMirror(
      new Date(now.getTime() - APPROVAL_MIRROR_FRESHNESS_BOUND_MS - 1).toISOString()
    );

    expect(atBoundary.event.metadata?.agedPendingApprovals).toBe(1);
    expect(atBoundary.event.metadata?.additionalContext).toContain("pending approval");
    expect(pastBoundary.event.metadata?.agedPendingApprovals).toBe(0);
    expect(pastBoundary.event.metadata?.additionalContext ?? "").not.toContain("pending approval");
  });

  const terminalStates = ["approved", "rejected", "expired"] as const;
  const mirrorAges = [
    { label: "fresh", ageMs: 0, announced: true },
    { label: "boundary", ageMs: APPROVAL_MIRROR_FRESHNESS_BOUND_MS, announced: true },
    { label: "stale", ageMs: APPROVAL_MIRROR_FRESHNESS_BOUND_MS + 1, announced: false }
  ] as const;

  it.each(terminalStates.flatMap((hubStatus) => mirrorAges.map((age) => ({ hubStatus, ...age }))))(
    "$label mirror pending versus hub $hubStatus: <=10-minute trust announces the mirrored row as an accepted false-alarm trade; stale drops it",
    ({ hubStatus, ageMs, announced }) => {
      const result = evaluateTerminalHubStateAgainstPendingMirror(
        hubStatus,
        new Date(now.getTime() - ageMs).toISOString()
      );

      expect(result.event.metadata?.agedPendingApprovals).toBe(announced ? 1 : 0);
      if (announced) {
        expect(result.event.metadata?.additionalContext).toContain("pending approval");
      } else {
        expect(result.event.metadata?.additionalContext ?? "").not.toContain("pending approval");
      }
    }
  );
});

describe("mirrorApprovalsReadAt", () => {
  const publishedAt = "2026-07-11T12:00:00.000Z";
  const nowMs = Date.parse("2026-07-11T12:01:00.000Z");

  it("is the publication time when no approvals marker is carried", () => {
    expect(mirrorApprovalsReadAt(publishedAt, undefined)).toBe(publishedAt);
    expect(mirrorApprovalsReadAt(publishedAt, [])).toBe(publishedAt);
    expect(mirrorApprovalsReadAt(publishedAt, [{ facet: "documents", since: "2026-07-01T00:00:00.000Z" }])).toBe(publishedAt);
  });

  it("is the carried marker when approvals were last read before this publication", () => {
    const since = "2026-07-11T11:40:00.000Z";
    const readAt = mirrorApprovalsReadAt(publishedAt, [{ facet: "approvals", since }]);

    expect(readAt).toBe(since);
    expect(isApprovalMirrorFresh(publishedAt, nowMs)).toBe(true);
    expect(isApprovalMirrorFresh(readAt, nowMs)).toBe(false);
  });

  it("never lets a marker newer than its own snapshot freshen carried approvals", () => {
    const stalePublication = "2026-07-11T11:00:00.000Z";
    const readAt = mirrorApprovalsReadAt(stalePublication, [{ facet: "approvals", since: "2026-07-11T12:00:30.000Z" }]);

    expect(readAt).toBe(stalePublication);
    expect(isApprovalMirrorFresh(readAt, nowMs)).toBe(false);
  });

  it("fails closed on a marker that is not a timestamp", () => {
    const readAt = mirrorApprovalsReadAt(publishedAt, [{ facet: "approvals", since: "recently" }]);

    expect(isApprovalMirrorFresh(readAt, nowMs)).toBe(false);
  });
});
