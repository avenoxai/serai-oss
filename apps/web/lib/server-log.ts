import { redactDiagnosticsText } from "@serai/core";

// SERVER-ONLY. The one place a web server module writes a caught error to the process log.
//
// A raw `console.error(tag, error)` prints the whole object: a PostgREST error's `details` / `hint`,
// an Error's stack and enumerable fields, and whatever request text, header value or credential
// reference an upstream client folded into it. Call sites hand the error here instead and the log
// line carries a fixed tag plus a small, flat detail object:
//
//   { name, message, code?, status?, details?, hint?, cause?, ...extra }
//
// Every free-text field goes through core's diagnostics redaction: secret-shaped spans are
// replaced and the text is length-capped. Non-secret diagnostic text (relation names, hosts,
// SQLSTATE wording) is kept on purpose, so an operator can still read what failed. The stack and
// the raw object are never logged.
//
// This module imports `@serai/core`; it must never be imported from a "use client" file
// (pinned by test/server-log-source-guard.test.ts).

type ServerLogExtra = Record<string, string | number | boolean | undefined>;
type ServerLogDetail = Record<string, string | number | boolean>;

const SAFE_NAME = /^[A-Za-z_$][\w$.]{0,63}$/;
const SAFE_CODE = /^[\w.:-]{1,64}$/;
const MAX_CAUSE_DEPTH = 2;
const RESERVED_KEYS = new Set(["name", "message", "code", "status", "details", "hint", "cause"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safeText(value: string): string {
  return redactDiagnosticsText(value);
}

function errorName(error: unknown): string {
  if (isRecord(error) && typeof error.name === "string" && SAFE_NAME.test(error.name)) return error.name;
  if (error instanceof Error) return "Error";
  return error === null ? "null" : typeof error;
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") return safeText(error);
  if (isRecord(error)) {
    if (typeof error.message === "string") return safeText(error.message);
    // Never serialise an unknown object: its fields are exactly what this module keeps out.
    return Array.isArray(error) ? "[array]" : "[object]";
  }
  return safeText(String(error));
}

function describeCause(cause: unknown, depth: number): string {
  const own = `${errorName(cause)}: ${errorMessage(cause)}`;
  const next = isRecord(cause) ? cause.cause : undefined;
  if (next === undefined || next === null || depth >= MAX_CAUSE_DEPTH) return own;
  return `${own} <- ${describeCause(next, depth + 1)}`;
}

/**
 * The flat, redacted detail for one caught value. Exported for tests and for the rare caller
 * that needs the same shape inside a larger line; log through `logServerError` otherwise.
 */
export function describeServerError(error: unknown, extra?: ServerLogExtra): ServerLogDetail {
  const detail: ServerLogDetail = { name: errorName(error), message: errorMessage(error) };
  if (isRecord(error)) {
    const { code, status, details, hint, cause } = error;
    if (typeof code === "string" && code) detail.code = SAFE_CODE.test(code) ? code : safeText(code);
    else if (typeof code === "number" && Number.isFinite(code)) detail.code = code;
    if (typeof status === "number" && Number.isFinite(status)) detail.status = status;
    if (typeof details === "string" && details) detail.details = safeText(details);
    if (typeof hint === "string" && hint) detail.hint = safeText(hint);
    if (cause !== undefined && cause !== null) detail.cause = safeText(describeCause(cause, 1));
  }
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value === undefined) continue;
    // A caller's extra never replaces a field derived from the error itself, except to supply a
    // `status` / `code` the error did not carry.
    if (RESERVED_KEYS.has(key) && key in detail) continue;
    detail[key] = typeof value === "string" ? safeText(value) : value;
  }
  return detail;
}

/** The only two console writes in this module (the source guard pins the count). */
function write(level: "error" | "warn", tag: string, detail: ServerLogDetail): void {
  if (level === "warn") console.warn(tag, detail);
  else console.error(tag, detail);
}

/** `console.error(tag, detail)` with the redacted detail of `error`. The tag is fixed copy. */
export function logServerError(tag: string, error: unknown, extra?: ServerLogExtra): void {
  write("error", tag, describeServerError(error, extra));
}

/** `console.warn(tag, detail)` with the redacted detail of `error`. The tag is fixed copy. */
export function logServerWarning(tag: string, error: unknown, extra?: ServerLogExtra): void {
  write("warn", tag, describeServerError(error, extra));
}

/**
 * `console.error(tag, fields)` for a server event that has no caught error object (a governed
 * decision whose reason the browser is not given, say). Every string field goes through the same
 * diagnostics redaction as an error message; `undefined` fields are dropped. The tag is fixed copy.
 */
export function logServerEvent(tag: string, fields: ServerLogExtra): void {
  const detail: ServerLogDetail = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    detail[key] = typeof value === "string" ? safeText(value) : value;
  }
  write("error", tag, detail);
}
