import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  OPERATING_MODE_APPROVALS_PATH,
  operatingModeHttpResponse,
  operatingModeSubmitOutcome
} from "../lib/operating-mode-outcome";

// B-C3-WEB-MODE-GOVERNED. A web mode change goes through the governed mode tools, so it can come
// back executed, waiting on an approval, or blocked. The panel may say "applied" and refresh the
// displayed posture for `executed` only.

const SET = { action: "set" as const, scope: "project" as const, modeLabel: "YOLO" };
const CLEAR = { action: "clear" as const, scope: "workspace" as const };

describe("operatingModeSubmitOutcome", () => {
  it("reports success and asks for a refresh only for an executed change", () => {
    const outcome = operatingModeSubmitOutcome(
      { ok: true },
      { kind: "ok", data: { status: "executed", action: "set", scope: "project", mode: "yolo", receiptId: "r1" } },
      SET
    );
    expect(outcome).toEqual({ kind: "executed", tone: "ok", text: "YOLO mode applied to project.", refresh: true });
    expect(operatingModeSubmitOutcome({ ok: true }, { kind: "ok", data: { status: "executed" } }, CLEAR))
      .toMatchObject({ kind: "executed", text: "Mode cleared for workspace.", refresh: true });
  });

  it("turns a pending approval into a pending state with a review link, never a success", () => {
    const outcome = operatingModeSubmitOutcome(
      { ok: true },
      { kind: "ok", data: { status: "needs_approval", approvalId: "approval_1", approvalExpiresAt: "2026-10-04T12:00:00.000Z", reason: "Tool requires approval." } },
      SET
    );
    expect(outcome).toEqual({
      kind: "needs_approval",
      tone: "pending",
      text: "YOLO mode for project needs an approval before it takes effect. Nothing has changed yet.",
      refresh: false,
      approvalId: "approval_1",
      approvalExpiresAt: "2026-10-04T12:00:00.000Z",
      approvalsHref: OPERATING_MODE_APPROVALS_PATH
    });
    expect(outcome.text).not.toMatch(/applied|cleared for/i);
  });

  it("reports a blocked change as an error with the reason, whatever the HTTP status says", () => {
    for (const ok of [true, false]) {
      const outcome = operatingModeSubmitOutcome(
        { ok },
        { kind: "blocked", message: "Seat cannot change modes.", data: { status: "blocked", reason: "Seat cannot change modes." } },
        CLEAR
      );
      expect(outcome).toEqual({
        kind: "blocked",
        tone: "error",
        text: "Clearing the workspace mode was blocked: Seat cannot change modes. Nothing has changed.",
        refresh: false
      });
    }
  });

  // c3-gov review N4. A `failed` router decision used to be folded into "blocked", so a tool that
  // broke mid-run was reported as a refusal with "Nothing has changed." — a claim the code cannot
  // make for a failure. `failed` now has its own wording; the other four are pinned to the exact
  // bytes main answers with.
  const BLOCKED_REASON = "Seat cannot change modes.";
  const FAILED_REASON = "connect ECONNREFUSED db-internal-7.example.invalid:6543";
  it.each([
    [
      "executed",
      { ok: true },
      { kind: "ok", data: { status: "executed" } },
      { kind: "executed", tone: "ok", text: "YOLO mode applied to project.", refresh: true }
    ],
    [
      "needs_approval",
      { ok: true },
      { kind: "ok", data: { status: "needs_approval", approvalId: "approval_1" } },
      {
        kind: "needs_approval",
        tone: "pending",
        text: "YOLO mode for project needs an approval before it takes effect. Nothing has changed yet.",
        refresh: false,
        approvalId: "approval_1",
        approvalExpiresAt: undefined,
        approvalsHref: "/approvals"
      }
    ],
    [
      "blocked",
      { ok: false },
      { kind: "blocked", message: BLOCKED_REASON, data: { status: "blocked", reason: BLOCKED_REASON } },
      {
        kind: "blocked",
        tone: "error",
        text: "YOLO mode for project was blocked: Seat cannot change modes. Nothing has changed.",
        refresh: false
      }
    ],
    [
      "failed",
      { ok: false },
      // The reason of a failed decision is whatever the handler threw; the panel never renders it
      // (w7-echo-followups), even when a response carries one.
      { kind: "failed", message: FAILED_REASON, data: { status: "failed", reason: FAILED_REASON } },
      {
        kind: "failed",
        tone: "error",
        text: "YOLO mode for project failed: the governed mode tool did not complete. Re-reading the current mode; review it before retrying.",
        refresh: true
      }
    ],
    [
      "unknown",
      { ok: true },
      { kind: "ok", data: { status: "host_execution_ticket" } },
      { kind: "error", tone: "error", text: "Mode update failed.", refresh: false }
    ]
  ] as const)("a %s decision reads as exactly what it was", (decision, response, payload, expected) => {
    const outcome = operatingModeSubmitOutcome(response, payload, SET);
    expect(outcome).toEqual(expected);
    if (decision === "failed") {
      expect(outcome.text).not.toContain("ECONNREFUSED");
      expect(outcome.text).not.toContain("db-internal-7");
      expect(outcome.text).not.toMatch(/blocked/i);
      expect(outcome.text).not.toMatch(/nothing has changed/i);
    }
    if (decision !== "executed") {
      // Only an executed change may have moved the mode for certain; a failed one may have, so it
      // re-reads too. A pending, blocked or unrecognised answer wrote nothing and does not.
      expect(outcome.refresh).toBe(decision === "failed");
      expect(outcome.tone).not.toBe("ok");
      expect(outcome.text).not.toMatch(/applied to|cleared for/i);
    }
  });

  it("reports a failed change as a failure whatever the HTTP status says, with a fallback reason", () => {
    for (const ok of [true, false]) {
      expect(operatingModeSubmitOutcome({ ok }, { kind: "failed", data: { status: "failed" } }, CLEAR)).toEqual({
        kind: "failed",
        tone: "error",
        text: "Clearing the workspace mode failed: the governed mode tool did not complete. Re-reading the current mode; review it before retrying.",
        refresh: true
      });
    }
  });

  it.each([
    ["set", SET],
    ["clear", CLEAR]
  ] as const)("asks the panel to re-read the mode after a failed %s, through the route's own 500 answer", (_action, context) => {
    // Whether a failed change was partly applied is unknown, so the displayed mode is re-read
    // rather than left at its pre-request value. A failed execution is a server error, not a refusal.
    const http = operatingModeHttpResponse({ kind: "ok", data: { status: "failed", reason: "ECONNREFUSED db-internal-7" } });
    expect(http.status).toBe(500);
    const outcome = operatingModeSubmitOutcome({ ok: false }, http.body, context);
    expect(outcome.kind).toBe("failed");
    expect(outcome.tone).toBe("error");
    expect(outcome.refresh).toBe(true);
    expect(outcome.text).not.toContain("ECONNREFUSED");
    expect(outcome.text).not.toMatch(/applied to|cleared for/i);
  });

  it.each([
    ["needs_approval", { kind: "ok", data: { status: "needs_approval", approvalId: "appr_1" } }],
    ["blocked", { kind: "blocked", data: { status: "blocked", reason: "refused" } }],
    ["error", { kind: "error", message: "Authentication required." }],
    // A body that is not exactly a failed status never earns the re-read.
    ["a failed-looking kind without the status", { kind: "failed", message: "x" }],
    ["a differently-cased status", { kind: "failed", data: { status: "FAILED" } }]
  ] as const)("does not re-read the mode for %s", (_label, payload) => {
    for (const ok of [true, false]) {
      expect(operatingModeSubmitOutcome({ ok }, payload, SET).refresh).toBe(false);
    }
  });

  it.each([
    ["a 2xx with no result body", { ok: true }, {}],
    ["a 2xx with an unknown status", { ok: true }, { kind: "ok", data: { status: "queued" } }],
    ["a 2xx whose data is not an object", { ok: true }, { kind: "ok", data: "executed" }],
    ["a needs_approval result without an approval id", { ok: true }, { kind: "ok", data: { status: "needs_approval" } }],
    ["an executed-looking body on a failed response", { ok: false }, { kind: "ok", data: { status: "executed" } }],
    ["a non-object payload", { ok: true }, "executed"],
    ["a null payload", { ok: true }, null]
  ] as const)("fails closed on %s", (_label, response, payload) => {
    const outcome = operatingModeSubmitOutcome(response, payload, SET);
    expect(outcome.kind).toBe("error");
    expect(outcome.tone).toBe("error");
    expect(outcome.refresh).toBe(false);
  });

  it("surfaces the server message for an error response", () => {
    expect(operatingModeSubmitOutcome({ ok: false }, { kind: "error", message: "Unknown mode \"turbo\"." }, SET).text)
      .toBe("Unknown mode \"turbo\".");
    expect(operatingModeSubmitOutcome({ ok: false }, { error: "Authentication required." }, SET).text)
      .toBe("Authentication required.");
    expect(operatingModeSubmitOutcome({ ok: false }, {}, SET).text).toBe("Mode update failed.");
  });
});

describe("operatingModeHttpResponse", () => {
  it("answers 200 only for an executed change", () => {
    const executed = { kind: "ok" as const, data: { status: "executed" as const } };
    expect(operatingModeHttpResponse(executed)).toEqual({ status: 200, body: executed });
  });

  it("answers 202 for a change waiting on an approval", () => {
    const pending = { kind: "ok" as const, data: { status: "needs_approval" as const, approvalId: "approval_1" } };
    expect(operatingModeHttpResponse(pending)).toEqual({ status: 202, body: pending });
  });

  it("answers 403 for a blocked change and 400 for an invalid request", () => {
    const blocked = { kind: "ok" as const, data: { status: "blocked" as const, reason: "refused" } };
    expect(operatingModeHttpResponse(blocked)).toEqual({
      status: 403,
      body: { kind: "blocked", message: "refused", data: blocked.data }
    });
    expect(operatingModeHttpResponse({ kind: "error", message: "bad" }))
      .toEqual({ status: 400, body: { kind: "error", message: "bad" } });
  });

  it("answers a failed change with a non-2xx and says failed, not blocked", () => {
    const failed = {
      kind: "ok" as const,
      data: { status: "failed" as const, reason: 'relation "x" does not exist', receiptId: "receipt_failed_1" }
    };
    const http = operatingModeHttpResponse(failed);
    // A failed execution is a server error, not a policy refusal. The reason is replaced by fixed
    // copy (it is the text the handler threw); the receipt id stays.
    expect(http).toEqual({
      status: 500,
      body: {
        kind: "failed",
        message: "the governed mode tool did not complete.",
        data: { status: "failed", reason: "the governed mode tool did not complete.", receiptId: "receipt_failed_1" }
      }
    });
    expect(JSON.stringify(http.body)).not.toContain("relation");
    expect(operatingModeSubmitOutcome({ ok: false }, http.body, SET).kind).toBe("failed");
  });

  // w7-echo-followups. An error result carries its own status: a typed refusal is a 403, a backend
  // failure a 503, and only an error without one (a validation refusal) is a 400.
  it.each([
    [
      "the owner/admin floor",
      { kind: "error" as const, message: "Operating-mode changes require an owner or admin seat.", status: 403, errorOrigin: "intentional" as const, code: "mode_change_requires_owner_or_admin" },
      403,
      { kind: "error", message: "Operating-mode changes require an owner or admin seat.", errorOrigin: "intentional", code: "mode_change_requires_owner_or_admin" }
    ],
    [
      "a backend failure",
      { kind: "error" as const, message: "The mode service is temporarily unavailable. Please try again.", status: 503, errorOrigin: "backend" as const },
      503,
      { kind: "error", message: "The mode service is temporarily unavailable. Please try again.", errorOrigin: "backend" }
    ],
    ["a validation refusal", { kind: "error" as const, message: "Unknown mode \"turbo\"." }, 400, { kind: "error", message: "Unknown mode \"turbo\"." }]
  ])("answers %s with its own status and no extra fields", (_label, result, status, body) => {
    const http = operatingModeHttpResponse(result);
    expect(http).toEqual({ status, body });
    expect(Object.keys(http.body as object)).toEqual(Object.keys(body));
    const outcome = operatingModeSubmitOutcome({ ok: false }, http.body, SET);
    expect(outcome).toEqual({ kind: "error", tone: "error", text: result.message, refresh: false });
  });

  it.each([200, 202, 302, 99, 600, Number.NaN])("never answers an error result with status %s", (status) => {
    const http = operatingModeHttpResponse({ kind: "error", message: "bad", status });
    expect(http.status).toBe(400);
  });

  it("keeps a blocked reason and a pending approval byte-identical", () => {
    const blocked = { kind: "ok" as const, data: { status: "blocked" as const, reason: "Policy forbids yolo here.", receiptId: "receipt_1" } };
    expect(JSON.stringify(operatingModeHttpResponse(blocked)))
      .toBe('{"status":403,"body":{"kind":"blocked","message":"Policy forbids yolo here.","data":{"status":"blocked","reason":"Policy forbids yolo here.","receiptId":"receipt_1"}}}');
    const pending = { kind: "ok" as const, data: { status: "needs_approval" as const, approvalId: "approval_1", reason: "Mode changes need an approval." } };
    expect(JSON.stringify(operatingModeHttpResponse(pending)))
      .toBe('{"status":202,"body":{"kind":"ok","data":{"status":"needs_approval","approvalId":"approval_1","reason":"Mode changes need an approval."}}}');
    const executed = { kind: "ok" as const, data: { status: "executed" as const } };
    expect(JSON.stringify(operatingModeHttpResponse(executed))).toBe('{"status":200,"body":{"kind":"ok","data":{"status":"executed"}}}');
    const demo = { kind: "demo" as const, reason: "explicit-demo", data: { status: "executed" } };
    expect(JSON.stringify(operatingModeHttpResponse(demo)))
      .toBe('{"status":200,"body":{"kind":"demo","reason":"explicit-demo","data":{"status":"executed"}}}');
  });

  it("round-trips through the panel: only the 200 produces a success outcome", () => {
    const results = [
      { kind: "ok" as const, data: { status: "executed" as const } },
      { kind: "ok" as const, data: { status: "needs_approval" as const, approvalId: "approval_1" } },
      { kind: "ok" as const, data: { status: "blocked" as const, reason: "refused" } },
      { kind: "error" as const, message: "bad" }
    ];
    const outcomes = results.map((result) => {
      const http = operatingModeHttpResponse(result);
      return operatingModeSubmitOutcome({ ok: http.status >= 200 && http.status < 300 }, http.body, SET).kind;
    });
    expect(outcomes).toEqual(["executed", "needs_approval", "blocked", "error"]);
  });
});

describe("operating-mode panel and route wiring", () => {
  const panel = readFileSync(resolve(process.cwd(), "app/app/tools/page-client.tsx"), "utf8");
  const route = readFileSync(resolve(process.cwd(), "app/api/tools/operating-mode/route.ts"), "utf8");
  const dao = readFileSync(resolve(process.cwd(), "lib/dao/operating-mode.ts"), "utf8");

  it("refreshes the displayed posture only when the outcome asks for it", () => {
    expect(panel).toContain("operatingModeSubmitOutcome(response, payload");
    expect(panel).toContain("if (outcome.refresh) onChanged();");
    expect(panel.match(/onChanged\(\)/g)).toHaveLength(1);
    // The old unconditional success message is gone.
    expect(panel).not.toContain("mode applied to ${targetScope}.`");
  });

  it("re-submits the same request with the approval id instead of writing directly", () => {
    expect(panel).toContain("send(awaitingApproval.request, awaitingApproval.approvalId)");
    expect(route).toContain("approvalId: typeof payload.approvalId === \"string\" ? payload.approvalId : undefined");
    expect(route).toContain("operatingModeHttpResponse(result)");
  });

  it("has no direct mode write left in the web DAO", () => {
    expect(dao).not.toMatch(/\.applyMode\(/);
    expect(dao).not.toMatch(/\.clearMode\(/);
    expect(dao).toContain("invokeToolThroughHub({");
    expect(dao).toContain('"hub.set_mode"');
    expect(dao).toContain('"hub.clear_mode"');
  });
});

// w8-web-mode-log. Logging a backend failure is the DAO's job, where the thrown error is in hand.
// The outcome mapping stays pure: it turns a result into a status and a body and writes no log line.
describe("operatingModeHttpResponse — no server log of its own", () => {
  it.each([
    [{ kind: "ok", data: { status: "executed", action: "set", scope: "project", mode: "safe", receiptId: "r1" } }, 200],
    [{ kind: "demo", data: { status: "executed", action: "clear", scope: "workspace" } }, 200],
    [{ kind: "ok", data: { status: "needs_approval", approvalId: "approval_1", reason: "Approval id is required for this gated tool." } }, 202],
    [{ kind: "ok", data: { status: "blocked", reason: "Policy engine evaluation failed; failing closed to block." } }, 403],
    [{ kind: "ok", data: { status: "failed", reason: "the governed mode tool did not complete.", receiptId: "r2" } }, 500],
    [{ kind: "error", message: "Unknown mode \"turbo\"." }, 400],
    [{ kind: "error", message: "The mode service is temporarily unavailable. Please try again.", status: 503, errorOrigin: "backend" }, 503]
  ] as const)("answers %j with %i and logs nothing", (result, status) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(operatingModeHttpResponse(result as Parameters<typeof operatingModeHttpResponse>[0]).status).toBe(status);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
