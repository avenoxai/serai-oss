import { describe, expect, it } from "vitest";
import { resolveSessionId, resolveSessionIdentity } from "../src/session-attribution.js";

// Regression 2026-07-25: 4,728 of 6,119 hub-verb receipts carried session_id = NULL because
// --session is optional and nothing read the SERAI_SESSION_ID the fleet supervisor already
// exports into every lane. The adoption funnel is per-session, so 77% of real hub usage read
// as "sessions that never touched the hub".
const SESSION = "5e1a004c-0000-4000-8000-00000000004c";
const AMBIENT = "9c1e2f04-1111-4222-8333-444455556666";
const HOST_NATIVE = "7ec3db2b-72e9-4d3e-9c0a-a4e126c67f11";
const CODEX_THREAD = "5e1a004b-0000-7000-8000-00000000004b";
const CODEX_SESSION = "019fd7b0-a362-7651-9014-b38e17c8fa11";

describe("resolveSessionId", () => {
  it("uses the explicit --session flag when given", () => {
    expect(resolveSessionId(SESSION, {})).toBe(SESSION);
  });

  it("falls back to the ambient SERAI_SESSION_ID the harness exports", () => {
    expect(resolveSessionId(undefined, { SERAI_SESSION_ID: AMBIENT })).toBe(AMBIENT);
  });

  it("falls back to the host-native Claude Code session id", () => {
    expect(resolveSessionId(undefined, { CLAUDE_CODE_SESSION_ID: HOST_NATIVE })).toBe(HOST_NATIVE);
  });

  it("falls back to the stable Codex thread before its process-session id", () => {
    expect(resolveSessionId(undefined, {
      CODEX_THREAD_ID: CODEX_THREAD,
      CODEX_SESSION_ID: CODEX_SESSION
    })).toBe(CODEX_THREAD);
  });

  it("uses the Codex process-session id when no thread id is available", () => {
    expect(resolveSessionId(undefined, { CODEX_SESSION_ID: CODEX_SESSION })).toBe(CODEX_SESSION);
  });

  it("keeps a nested Claude Code session distinct from its inherited Codex thread", () => {
    expect(resolveSessionId(undefined, {
      CLAUDE_CODE_SESSION_ID: HOST_NATIVE,
      CODEX_THREAD_ID: CODEX_THREAD,
      CODEX_SESSION_ID: CODEX_SESSION
    })).toBe(HOST_NATIVE);
  });

  it("prefers the explicit flag over the ambient session", () => {
    expect(resolveSessionId(SESSION, {
      SERAI_SESSION_ID: AMBIENT,
      CLAUDE_CODE_SESSION_ID: HOST_NATIVE
    })).toBe(SESSION);
  });

  it("prefers SERAI_SESSION_ID over the host-native session id", () => {
    expect(resolveSessionId(undefined, {
      SERAI_SESSION_ID: AMBIENT,
      CLAUDE_CODE_SESSION_ID: HOST_NATIVE
    })).toBe(AMBIENT);
  });

  // P0.R1 preserved: with neither source, stay unattributed rather than invent an id.
  it("returns undefined when there is no flag and no ambient session", () => {
    expect(resolveSessionId(undefined, {})).toBeUndefined();
  });

  it.each([
    ["empty string flag", "", {}],
    ["whitespace-only flag", "   ", {}],
    ["empty ambient", undefined, { SERAI_SESSION_ID: "" }],
    ["whitespace-only ambient", undefined, { SERAI_SESSION_ID: "  " }],
    ["empty host-native session", undefined, { CLAUDE_CODE_SESSION_ID: "" }],
    ["whitespace-only host-native session", undefined, { CLAUDE_CODE_SESSION_ID: "  " }],
    ["empty Codex thread", undefined, { CODEX_THREAD_ID: "" }],
    ["whitespace-only Codex session", undefined, { CODEX_SESSION_ID: "  " }],
    ["null flag", null, {}]
  ])("treats %s as unattributed", (_label, flagValue, env) => {
    expect(resolveSessionId(flagValue, env as NodeJS.ProcessEnv)).toBeUndefined();
  });

  it("falls through to the ambient session when the flag is blank", () => {
    expect(resolveSessionId("  ", { SERAI_SESSION_ID: AMBIENT })).toBe(AMBIENT);
  });

  it("trims surrounding whitespace from both sources", () => {
    expect(resolveSessionId(` ${SESSION} `, {})).toBe(SESSION);
    expect(resolveSessionId(undefined, { SERAI_SESSION_ID: ` ${AMBIENT} ` })).toBe(AMBIENT);
    expect(resolveSessionId(undefined, { CLAUDE_CODE_SESSION_ID: ` ${HOST_NATIVE} ` })).toBe(HOST_NATIVE);
    expect(resolveSessionId(undefined, { CODEX_THREAD_ID: ` ${CODEX_THREAD} ` })).toBe(CODEX_THREAD);
    expect(resolveSessionId(undefined, { CODEX_SESSION_ID: ` ${CODEX_SESSION} ` })).toBe(CODEX_SESSION);
  });

  it("accepts a non-string flag value without throwing", () => {
    expect(resolveSessionId(12345, {})).toBe("12345");
  });
});

describe("resolveSessionIdentity", () => {
  it.each([
    ["explicit flag", SESSION, { SERAI_SESSION_ID: AMBIENT, CLAUDE_CODE_SESSION_ID: HOST_NATIVE }, true, { id: SESSION, source: "flag" }],
    ["Serai environment", AMBIENT, { SERAI_SESSION_ID: AMBIENT, CLAUDE_CODE_SESSION_ID: HOST_NATIVE }, false, { id: AMBIENT, source: "env-serai" }],
    ["host environment", HOST_NATIVE, { CLAUDE_CODE_SESSION_ID: HOST_NATIVE }, false, { id: HOST_NATIVE, source: "env-host" }],
    ["Codex thread environment", CODEX_THREAD, { CODEX_THREAD_ID: CODEX_THREAD, CODEX_SESSION_ID: CODEX_SESSION }, false, { id: CODEX_THREAD, source: "env-host" }],
    ["Codex session environment", CODEX_SESSION, { CODEX_SESSION_ID: CODEX_SESSION }, false, { id: CODEX_SESSION, source: "env-host" }],
    ["no carrier", undefined, {}, false, { id: null, source: "none" }]
  ] as const)("reports the %s carrier", (_label, flagValue, env, explicit, expected) => {
    expect(resolveSessionIdentity(flagValue, env, explicit)).toEqual(expected);
  });
});
