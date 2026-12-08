import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTaskComposerMutationBody, TaskComposer } from "../app/app/activity/task-composer";
import { composerNoticeFromResponse } from "../app/app/activity/task-composer-notice";
import { isWriteCapableRole } from "../lib/actor-auth";

// Gap 1 — the non-coder intake valve's load-bearing surface is the pure response mapper. It reads
// the NESTED { result } envelope the DAO returns and turns each status into a user-facing notice.

describe("composerNoticeFromResponse", () => {
  it("maps a fresh applied enqueue to a pending notice carrying taskId + receiptId", () => {
    const notice = composerNoticeFromResponse(200, {
      result: { applied: true, idempotent: false, resourceId: "task_x", receipt: { id: "rcpt_x" } }
    });
    expect(notice.tone).toBe("pending");
    expect(notice.taskId).toBe("task_x");
    expect(notice.receiptId).toBe("rcpt_x");
    expect(notice.message).toMatch(/enqueued/i);
  });

  it("maps an idempotent replay to the 'already enqueued' message", () => {
    const notice = composerNoticeFromResponse(200, {
      result: { applied: true, idempotent: true, resourceId: "task_x", receipt: { id: "rcpt_x" } }
    });
    expect(notice.tone).toBe("pending");
    expect(notice.message).toMatch(/already enqueued/i);
  });

  it("maps applied:false (held) to a pending notice surfacing the decision reason", () => {
    const notice = composerNoticeFromResponse(200, {
      result: { applied: false, decisionReason: "Needs admin approval.", receipt: { id: "rcpt_y" } }
    });
    expect(notice.tone).toBe("pending");
    expect(notice.message).toMatch(/Needs admin approval/);
    expect(notice.receiptId).toBe("rcpt_y");
    expect(notice.taskId).toBeUndefined();
  });

  it("maps 401 to the expired-session error copy", () => {
    const notice = composerNoticeFromResponse(401, { error: "Authentication required." });
    expect(notice.tone).toBe("error");
    expect(notice.message).toMatch(/session expired/i);
  });

  it("maps 403 to the write-seat error copy, surfacing the server message", () => {
    const notice = composerNoticeFromResponse(403, { error: "This action requires a write-capable role." });
    expect(notice.tone).toBe("error");
    expect(notice.message).toBe("This action requires a write-capable role.");
  });

  it("maps 409 to stale-view copy and 400 to a brief error", () => {
    const stale = composerNoticeFromResponse(409, { error: "conflict", conflict: true });
    expect(stale.tone).toBe("error");
    expect(stale.message).toMatch(/out of date/i);

    const bad = composerNoticeFromResponse(400, { error: "Task brief is required." });
    expect(bad.tone).toBe("error");
    expect(bad.message).toBe("Task brief is required.");
  });

  it("falls through to a generic defined error on an unmapped status (e.g. 500)", () => {
    const notice = composerNoticeFromResponse(500, {});
    expect(notice.tone).toBe("error");
    expect(notice.message).toBeDefined();
    expect(notice.message.length).toBeGreaterThan(0);
  });

  it("reads the NESTED result, never a top-level resourceId/receipt (regression)", () => {
    const notice = composerNoticeFromResponse(200, {
      // Decoys at the top level that an incorrect reader would pick up:
      resourceId: "top_level_should_be_ignored",
      receipt: { id: "top_level_receipt_ignored" },
      result: { applied: true, idempotent: false, resourceId: "nested_task", receipt: { id: "nested_rcpt" } }
    });
    expect(notice.taskId).toBe("nested_task");
    expect(notice.receiptId).toBe("nested_rcpt");
  });

  it("does not throw and returns an error notice for an empty/200-without-result body", () => {
    const notice = composerNoticeFromResponse(200, {});
    expect(notice.tone).toBe("error");
    expect(notice.message.length).toBeGreaterThan(0);
  });
});

describe("isWriteCapableRole — origination seat boundary (Gap 1, decision 3)", () => {
  it("admits editor/admin/owner and rejects operator/viewer/undefined", () => {
    expect(isWriteCapableRole("editor")).toBe(true);
    expect(isWriteCapableRole("admin")).toBe(true);
    expect(isWriteCapableRole("owner")).toBe(true);
    expect(isWriteCapableRole("operator")).toBe(false);
    expect(isWriteCapableRole("viewer")).toBe(false);
    expect(isWriteCapableRole(undefined)).toBe(false);
  });
});

describe("TaskComposer actor binding", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("carries the authenticated actorId when the viewer owns a bound seat", () => {
    expect(buildTaskComposerMutationBody({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      ownedSeatId: "agent_codex"
    }, "Investigate the queue backlog.")).toEqual({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "enqueue_task",
      params: { brief: "Investigate the queue backlog." }
    });
  });

  it("disables origination and produces no request when the viewer has no bound seat", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const props = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "owner_fallback",
      ownedSeatId: null
    };

    const html = renderToStaticMarkup(createElement(TaskComposer, props));

    expect(html).toContain("Connect an agent seat to originate tasks");
    expect(html).toMatch(/<textarea[^>]*disabled/);
    expect(html).toMatch(/<button[^>]*disabled/);
    expect(buildTaskComposerMutationBody(props, "This must not enqueue.")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
