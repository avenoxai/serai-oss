import { inspect } from "node:util";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// w9-web-log-redaction. Web server modules used to hand a caught error straight to
// `console.error(tag, error)`, so whatever the backend put into the object (a credential inside a
// connection string, a token echoed by an upstream, PostgREST `details` / `hint`, the stack) went
// to the process log verbatim. `lib/server-log.ts` is now the one writer: fixed tag, error name,
// and text that has been through core's diagnostics redaction. HTTP responses do not change.

const mocks = vi.hoisted(() => ({ mutateOperatingMode: vi.fn() }));

vi.mock("../lib/dao/operating-mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/dao/operating-mode")>(),
  mutateOperatingMode: mocks.mutateOperatingMode
}));

import { POST as postOperatingMode } from "../app/api/tools/operating-mode/route";
import { resolveSupabaseScope } from "../lib/scope-resolver";
import { describeServerError, logServerError, logServerEvent, logServerWarning } from "../lib/server-log";
import { SKILL_BACKEND_ERROR_MESSAGE, clampSkillDashboardResult } from "../lib/skill-dashboard-bounds";

// Assembled at runtime: a credential-shaped literal must not sit in a tracked file.
const FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const FAKE_PASSWORD = ["FAKE", "TEST", "PASSWORD", "xxxxxxxxxxxx"].join("_");
const FAKE_DB_URL = ["postgres://serai_app", `${FAKE_PASSWORD}@db.internal:5432/serai`].join(":");
const HOSTILE = `connect to ${FAKE_DB_URL} refused for relation "public.workspaces"; upstream echoed ${FAKE_SECRET}`;

/** Everything a console spy received, Error objects (message, stack, own fields) included. */
function loggedText(spy: { mock: { calls: unknown[][] } }): string {
  return inspect(spy.mock.calls, { depth: 10, breakLength: Infinity, maxStringLength: Infinity });
}

function expectNoSecret(spy: { mock: { calls: unknown[][] } }): void {
  const text = loggedText(spy);
  expect(text).not.toContain(FAKE_SECRET);
  expect(text).not.toContain("FAKE_TEST_TOKEN");
  expect(text).not.toContain(FAKE_PASSWORD);
}

let consoleError: ReturnType<typeof vi.spyOn>;
let consoleWarn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  mocks.mutateOperatingMode.mockReset();
});

describe("describeServerError", () => {
  it("describes an Error by name and message and never carries the stack", () => {
    const error = new TypeError("fetch failed");
    const detail = describeServerError(error);

    expect(detail).toEqual({ name: "TypeError", message: "fetch failed" });
    expect(Object.keys(detail)).not.toContain("stack");
    expect(JSON.stringify(detail)).not.toContain("server-log.test");
  });

  it.each([
    ["a string", "backend said no", { name: "string", message: "backend said no" }],
    ["a number", 42, { name: "number", message: "42" }],
    ["undefined", undefined, { name: "undefined", message: "undefined" }],
    ["null", null, { name: "null", message: "null" }]
  ])("describes %s by its type and string form", (_label, value, expected) => {
    expect(describeServerError(value)).toEqual(expected);
  });

  it("keeps a PostgREST-shaped object's code verbatim and redacts message, details and hint", () => {
    const detail = describeServerError({
      message: `permission denied for table skill_candidates (${FAKE_SECRET})`,
      details: `Failing row contains (${FAKE_DB_URL}).`,
      hint: `Retry with ${FAKE_SECRET}.`,
      code: "42501",
      status: 403
    });

    expect(detail.name).toBe("object");
    expect(detail.code).toBe("42501");
    expect(detail.status).toBe(403);
    expect(String(detail.message)).toContain("permission denied for table skill_candidates");
    expect(String(detail.details)).toContain("db.internal:5432/serai");
    expect(Object.keys(detail).sort()).toEqual(["code", "details", "hint", "message", "name", "status"]);
    const text = JSON.stringify(detail);
    expect(text).not.toContain(FAKE_SECRET);
    expect(text).not.toContain(FAKE_PASSWORD);
  });

  it("uses a PostgREST error's own safe name and ignores a name that is not identifier-shaped", () => {
    expect(describeServerError({ name: "PostgrestError", message: "boom" }).name).toBe("PostgrestError");
    expect(describeServerError({ name: `x ${FAKE_SECRET}`, message: "boom" }).name).toBe("object");
    const forged = new Error("boom");
    forged.name = `Bearer ${FAKE_SECRET}`;
    expect(describeServerError(forged).name).toBe("Error");
  });

  it("redacts a code that is not enum-shaped instead of echoing it", () => {
    const detail = describeServerError({ message: "boom", code: `code ${FAKE_SECRET}` });
    expect(String(detail.code)).not.toContain(FAKE_SECRET);
    expect(describeServerError({ message: "boom", code: "PGRST116" }).code).toBe("PGRST116");
    expect(describeServerError({ message: "boom", code: 23505 }).code).toBe(23505);
    expect(describeServerError({ message: "boom", code: "" })).toEqual({ name: "object", message: "boom" });
  });

  it("never serialises an object that has no message", () => {
    const detail = describeServerError({ body: { authorization: `Bearer ${FAKE_SECRET}` }, headers: { cookie: FAKE_SECRET } });
    expect(detail).toEqual({ name: "object", message: "[object]" });
    expect(describeServerError([FAKE_SECRET])).toEqual({ name: "object", message: "[array]" });
  });

  it("ignores an Error's own enumerable fields (request, response, config)", () => {
    const error = Object.assign(new Error("upstream 500"), {
      request: { headers: { authorization: `Bearer ${FAKE_SECRET}` } },
      response: { body: HOSTILE }
    });
    expect(describeServerError(error)).toEqual({ name: "Error", message: "upstream 500" });
  });

  it("summarises a nested cause chain, redacted and bounded in depth", () => {
    const root = new Error(`root ${FAKE_SECRET}`);
    const middle = new Error("middle failed", { cause: root });
    const deepest = new Error("never shown");
    (root as Error & { cause?: unknown }).cause = deepest;
    const detail = describeServerError(new Error("outer failed", { cause: middle }));

    expect(detail.name).toBe("Error");
    expect(detail.message).toBe("outer failed");
    expect(String(detail.cause)).toMatch(/^Error: middle failed <- Error: root /);
    expect(String(detail.cause)).not.toContain(FAKE_SECRET);
    expect(String(detail.cause)).not.toContain("never shown");
  });

  it("caps a 5 KB message", () => {
    const detail = describeServerError(new Error("x".repeat(5 * 1024)));
    expect(String(detail.message).length).toBeLessThan(900);
    expect(String(detail.message).endsWith("...[truncated]")).toBe(true);
  });

  it("redacts secret-shaped spans and a URL credential but keeps the non-secret diagnostic text", () => {
    const message = String(describeServerError(new Error(HOSTILE)).message);
    expect(message).not.toContain(FAKE_SECRET);
    expect(message).not.toContain(FAKE_PASSWORD);
    expect(message).toContain('relation "public.workspaces"');
    expect(message).toContain("db.internal:5432/serai");
  });

  it("drops undefined extras, redacts string extras and never lets an extra replace a derived field", () => {
    const detail = describeServerError(
      { message: "boom", code: "42P01" },
      { status: 503, attempt: 2, retryable: false, note: `saw ${FAKE_SECRET}`, skipped: undefined, code: "forged", name: "forged" }
    );
    expect(detail).toMatchObject({ name: "object", message: "boom", code: "42P01", status: 503, attempt: 2, retryable: false });
    expect(Object.keys(detail)).not.toContain("skipped");
    expect(String(detail.note)).not.toContain(FAKE_SECRET);
  });
});

describe("logServerError / logServerWarning", () => {
  it("writes exactly the tag and the redacted detail to console.error", () => {
    logServerError("[unit] failed", new Error(HOSTILE), { status: 503 });

    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleWarn).not.toHaveBeenCalled();
    const [tag, detail, ...rest] = consoleError.mock.calls[0]!;
    expect(tag).toBe("[unit] failed");
    expect(rest).toEqual([]);
    expect(detail).toEqual(describeServerError(new Error(HOSTILE), { status: 503 }));
    expectNoSecret(consoleError);
  });

  it("writes to console.warn for a warning", () => {
    logServerWarning("[unit] degraded", { message: HOSTILE, code: "PGRST301" });

    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalledTimes(1);
    expect(consoleWarn.mock.calls[0]![0]).toBe("[unit] degraded");
    expect(consoleWarn.mock.calls[0]![1]).toMatchObject({ name: "object", code: "PGRST301" });
    expectNoSecret(consoleWarn);
  });
});

describe("logServerEvent", () => {
  it("writes the tag and the fields to console.error, redacting every string field", () => {
    logServerEvent("[unit] decision reason withheld", {
      decision: "blocked",
      receiptId: "rcpt_1",
      reason: `Policy engine evaluation failed; failing closed to block: ${HOSTILE}`,
      attempts: 3,
      retried: false
    });
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledTimes(1);
    const [tag, detail] = consoleError.mock.calls[0] as [string, Record<string, unknown>];
    expect(tag).toBe("[unit] decision reason withheld");
    expect(Object.keys(detail)).toEqual(["decision", "receiptId", "reason", "attempts", "retried"]);
    expect(detail).toMatchObject({ decision: "blocked", receiptId: "rcpt_1", attempts: 3, retried: false });
    expect(detail.reason).toMatch(/^Policy engine evaluation failed; failing closed to block: connect to /);
    expect(detail.reason).toContain('relation "public.workspaces"');
    expectNoSecret(consoleError);
  });

  it("drops undefined fields and caps a long one", () => {
    logServerEvent("[unit] failed decision", { receiptId: undefined, reason: "x".repeat(5000) });
    const [, detail] = consoleError.mock.calls[0] as [string, { reason: string }];
    expect(Object.keys(detail)).toEqual(["reason"]);
    expect(detail.reason.length).toBeLessThan(1000);
    expect(detail.reason.endsWith("...[truncated]")).toBe(true);
  });

  it("writes an empty detail object when it is given no fields", () => {
    logServerEvent("[unit] empty", {});
    expect(consoleError).toHaveBeenCalledWith("[unit] empty", {});
  });
});

describe("log sites keep secrets out of the process log (STEP 0)", () => {
  it("scope-resolver: a failing workspace lookup", async () => {
    const failing = { data: null, error: { message: HOSTILE, details: `row (${FAKE_SECRET})`, hint: FAKE_DB_URL, code: "42P01" } };
    const query = {
      select: () => query,
      eq: () => query,
      in: () => query,
      order: () => query,
      limit: () => query,
      maybeSingle: async () => failing,
      then: <T>(onFulfilled: (value: typeof failing) => T) => Promise.resolve(failing).then(onFulfilled)
    };
    const client = {
      auth: { getUser: async () => ({ data: { user: { id: "user_avenox" } }, error: null }) },
      from: () => query
    } as unknown as SupabaseClient;

    const result = await resolveSupabaseScope(client, { workspaceId: "ws_user" });

    expect(JSON.stringify(result)).toBe('{"error":"Could not resolve workspace scope."}');
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls[0]![0]).toBe("[scope-resolver] workspace/project lookup failed");
    expect(consoleError.mock.calls[0]![1]).toMatchObject({ name: "object", code: "42P01" });
    expect(loggedText(consoleError)).toContain('relation "public.workspaces"');
    expectNoSecret(consoleError);
  });

  it("skill-dashboard-bounds: a backend failure message", () => {
    const result = clampSkillDashboardResult({ kind: "error", message: HOSTILE, status: 503 }, 200);

    expect(JSON.stringify(result)).toBe(JSON.stringify({ kind: "error", message: SKILL_BACKEND_ERROR_MESSAGE, status: 503 }));
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls[0]![0]).toBe("[skills.dashboard] backend failure");
    expect(consoleError.mock.calls[0]![1]).toMatchObject({ status: 503 });
    expectNoSecret(consoleError);
  });

  it("operating-mode route: the generic catch", async () => {
    mocks.mutateOperatingMode.mockRejectedValue(
      Object.assign(new Error(HOSTILE), { request: { headers: { authorization: `Bearer ${FAKE_SECRET}` } } })
    );

    const response = await postOperatingMode(new Request("https://app.localhost/api/tools/operating-mode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set", scope: "workspace", mode: "safe", workspaceId: "ws_demo", projectId: "proj_serai" })
    }) as NextRequest);

    expect(response.status).toBe(400);
    expect(await response.text()).toBe('{"error":"Unable to update operating mode."}');
    expect(mocks.mutateOperatingMode).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls[0]![0]).toBe("Failed to update operating mode");
    expect(consoleError.mock.calls[0]![1]).toMatchObject({ name: "Error" });
    expectNoSecret(consoleError);
  });
});
