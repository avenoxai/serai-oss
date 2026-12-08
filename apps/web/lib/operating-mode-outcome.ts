// What the operating-mode panel may tell the operator after a mode change request.
//
// A mode change goes through the governed mode tools (lib/dao/operating-mode.ts), so the server
// answers one of four things: the change executed, it is waiting on an approval, it was blocked,
// or the tool failed while running. Only `executed` is known to have changed the posture; a
// failure is the one answer that cannot promise the posture is untouched. This module is the
// single place that turns the route's response into panel state, kept free of React so the rule
// "a pending, blocked or failed change never reads as success" is unit-testable. `refresh` asks
// the panel to re-read the mode from the server: an executed change moved it, and a failed one
// may have, so both re-read. A pending or blocked change wrote nothing and does not.

export const OPERATING_MODE_APPROVALS_PATH = "/approvals";

/**
 * The only reason a `failed` change is ever given to the browser. The router's reason for a failed
 * decision is the text the handler threw, which can be backend detail; the receipt id stays in the
 * body so the operator can look the failure up.
 */
export const OPERATING_MODE_FAILED_REASON = "the governed mode tool did not complete.";

export type OperatingModeSubmitContext = {
  action: "set" | "clear";
  scope: "workspace" | "project";
  /** Display label of the requested mode (set only). */
  modeLabel?: string;
};

export type OperatingModeSubmitOutcome =
  | { kind: "executed"; tone: "ok"; text: string; refresh: true }
  | {
      kind: "needs_approval";
      tone: "pending";
      text: string;
      refresh: false;
      approvalId: string;
      approvalExpiresAt?: string;
      approvalsHref: string;
    }
  | { kind: "blocked"; tone: "error"; text: string; refresh: false }
  | { kind: "failed"; tone: "error"; text: string; refresh: true }
  | { kind: "error"; tone: "error"; text: string; refresh: false };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function describe(context: OperatingModeSubmitContext): string {
  return context.action === "set"
    ? `${context.modeLabel ?? "The"} mode for ${context.scope}`
    : `Clearing the ${context.scope} mode`;
}

/**
 * Fold the operating-mode route response into panel state. Fail-closed: anything that is not an
 * explicit `executed` result is reported as not applied, including a 2xx with an unknown shape.
 */
export function operatingModeSubmitOutcome(
  response: { ok: boolean },
  payload: unknown,
  context: OperatingModeSubmitContext
): OperatingModeSubmitOutcome {
  const body = record(payload);
  const data = record(body.data);
  const status = text(data.status);

  if (status === "needs_approval" && text(data.approvalId)) {
    return {
      kind: "needs_approval",
      tone: "pending",
      text: `${describe(context)} needs an approval before it takes effect. Nothing has changed yet.`,
      refresh: false,
      approvalId: String(data.approvalId),
      approvalExpiresAt: text(data.approvalExpiresAt),
      approvalsHref: OPERATING_MODE_APPROVALS_PATH
    };
  }
  if (status === "blocked") {
    return {
      kind: "blocked",
      tone: "error",
      text: `${describe(context)} was blocked: ${text(data.reason) ?? text(body.message) ?? "the governed mode tool refused it."} Nothing has changed.`,
      refresh: false
    };
  }
  if (status === "failed") {
    // Not a refusal, and not "nothing has changed": the tool ran and did not complete, so the
    // panel cannot vouch for the mode either way. It re-reads the mode instead of leaving the
    // pre-request posture on screen; the message still reads as a failure, never as applied.
    return {
      kind: "failed",
      tone: "error",
      // Fixed copy on purpose: whatever reason a response carries for a failure is not rendered.
      text: `${describe(context)} failed: ${OPERATING_MODE_FAILED_REASON} Re-reading the current mode; review it before retrying.`,
      refresh: true
    };
  }
  if (response.ok && status === "executed") {
    return {
      kind: "executed",
      tone: "ok",
      text: context.action === "set"
        ? `${context.modeLabel ?? "The"} mode applied to ${context.scope}.`
        : `Mode cleared for ${context.scope}.`,
      refresh: true
    };
  }
  return {
    kind: "error",
    tone: "error",
    text: text(body.message) ?? text(body.error) ?? "Mode update failed.",
    refresh: false
  };
}

type OperatingModeDaoResult =
  | { kind: "ok"; data: { status: "executed" | "needs_approval" | "blocked" | "failed"; reason?: string } }
  | { kind: "error"; message: string; status?: number; errorOrigin?: "backend" | "intentional"; code?: string }
  | { kind: "demo"; reason: string; data: unknown };

/**
 * The HTTP answer for a mode change. Only `executed` is a 200: a change that is waiting on an
 * approval is 202 (recorded, not applied) and a refused one is 403, so a client that only looks at
 * `response.ok` cannot mistake a refusal for success. A failed execution answers 500 rather than
 * masquerading as a refusal and is labelled `failed` in the body, with fixed
 * copy in place of the router's reason. An error result answers its own 4xx/5xx status (a typed
 * refusal 401/403, a backend failure 503); one without a status is an invalid request, 400.
 */
export function operatingModeHttpResponse(result: OperatingModeDaoResult): { status: number; body: unknown } {
  if (result.kind === "error") {
    const status = result.status !== undefined && Number.isInteger(result.status) && result.status >= 400 && result.status <= 599
      ? result.status
      : 400;
    return {
      status,
      body: {
        kind: "error",
        message: result.message,
        ...(result.errorOrigin ? { errorOrigin: result.errorOrigin } : {}),
        ...(result.code ? { code: result.code } : {})
      }
    };
  }
  if (result.kind === "ok" && result.data.status === "needs_approval") return { status: 202, body: result };
  if (result.kind === "ok" && result.data.status === "blocked") {
    return { status: 403, body: { kind: "blocked", message: result.data.reason, data: result.data } };
  }
  if (result.kind === "ok" && result.data.status === "failed") {
    return {
      status: 500,
      body: {
        kind: "failed",
        message: OPERATING_MODE_FAILED_REASON,
        data: { ...result.data, reason: OPERATING_MODE_FAILED_REASON }
      }
    };
  }
  return { status: 200, body: result };
}
