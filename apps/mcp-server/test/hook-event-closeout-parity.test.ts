import { describe, expect, it } from "vitest";
import {
  assertDeclaredNoSkillReason,
  assertSkillCloseoutUnavailableClaim,
  DECLARED_NO_SKILL_REASON_MIN_LENGTH,
  DECLARED_NO_SKILL_REASON_SHAPE,
  evaluateHookEvent,
  LEGACY_SESSIONLESS_NO_SKILL_REASON,
  SKILL_CLOSEOUT_LEGACY_DEPRECATION_NOTE,
  SKILL_CLOSEOUT_UNAVAILABLE_CODES,
  SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS,
  type HookEvaluationInput
} from "@serai/core";

/**
 * skr-p1-0905 SKR-19 — the Stop closeout contract must mean the SAME thing on both transports.
 *
 * Wave 1 (skr-p0-0905 SKR-2) put three guards on `hub hook-stop` only: a >=20-character
 * non-generic floor on `--noSkillReason`, reclassification of the sessionless plumbing sentence to
 * `closeout-unavailable/no_session_scope`, and a contradiction guard that refuses
 * `no_session_scope` next to an asserted session id. `hub_hook_event` passed `noSkillReason`
 * straight through and did not advertise `skillCloseoutUnavailable` at all, so a desktop/MCP agent
 * could still record a 3-character reason (or the plumbing sentence) as a durable verdict — the
 * exact rows this campaign exists to stop writing.
 *
 * This file is the parity contract. Every expectation is DERIVED from the same core primitives the
 * CLI parse site calls (`apps/cli/src/index.ts` runs `assertDeclaredNoSkillReason` and
 * `assertSkillCloseoutUnavailableClaim`, then hands the result to `evaluateHookEvent`), so a change
 * to the CLI's classification moves both sides of every assertion at once. No message, code or
 * length constant is restated here as a literal.
 */

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";
process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER = "";

const { toolLoader, getRuntimeStore } = await import("../src/server-context.js");
const runtimeStore = getRuntimeStore();
const { registerContextTools, resolveMcpSkillCloseoutDeclaration } = await import("../src/tools/context.js");
const { GENERIC_MCP_TOOL_ERROR, sanitizeMcpErrorForAgent } = await import("../src/errors.js");
registerContextTools();

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;
const SURFACE = "mcp" as const;
const ASSERTED_SESSION_ID = "5e1a0045-0000-4000-8000-000000000045";

interface CloseoutEnvelope {
  action?: string;
  noSkillReason?: string;
  closeoutUnavailable?: {
    reasonCode?: string;
    explanation?: string;
    legacy?: boolean;
    legacyNoSkillReason?: string;
    deprecationNote?: string;
  };
}

interface HookResponse {
  reason: string;
  requiredAction?: string;
  event: { metadata?: { skillForgeCloseout?: CloseoutEnvelope } };
  skillForge?: { decision: { action: string; noSkillReason?: string } };
}

async function invokeHookEvent(input: Record<string, unknown>): Promise<HookResponse> {
  const entry = toolLoader.getEntry("hub_hook_event");
  expect(entry, "hub_hook_event is not registered with the loader").toBeDefined();
  const response = await entry!.handler(input) as { content: Array<{ text: string }> };
  return JSON.parse(response.content[0]!.text) as HookResponse;
}

/**
 * The CLI's own classification for the same declaration, computed the way `hub hook-stop` computes
 * it: run the two core asserts at the "parse site", then evaluate. Taking the snapshot immediately
 * before the MCP call means both sides see identical store state, so any difference is transport
 * drift and nothing else.
 */
function cliCloseoutFor(
  declaration: { noSkillReason?: string; skillCloseoutUnavailable?: string },
  sessionId: string | undefined
) {
  const hookInput: HookEvaluationInput = {
    ...SCOPE,
    surface: SURFACE,
    ...(sessionId ? { sessionId } : {}),
    eventName: "Stop",
    task: "wrap up a lane",
    ...(declaration.noSkillReason
      ? { noSkillReason: assertDeclaredNoSkillReason(declaration.noSkillReason) }
      : {}),
    ...(declaration.skillCloseoutUnavailable
      ? {
          skillCloseoutUnavailable: assertSkillCloseoutUnavailableClaim({
            code: declaration.skillCloseoutUnavailable,
            sessionId,
            sessionIdSource: "flag"
          })
        }
      : {})
  };
  const evaluation = evaluateHookEvent(runtimeStore.snapshot(), hookInput);
  return {
    reason: evaluation.reason,
    closeout: evaluation.event.metadata?.skillForgeCloseout as CloseoutEnvelope | undefined
  };
}

/** The six inputs the wave-1 lane-S review classified end to end on the CLI. */
const ACCEPTED_CASES = [
  {
    name: "governed unavailable code",
    // Deliberately sessionless: `no_session_scope` next to an asserted session id is the one claim
    // the hub can falsify, and the contradiction guard below owns that direction.
    session: undefined,
    declaration: { skillCloseoutUnavailable: SKILL_CLOSEOUT_UNAVAILABLE_CODES[0] },
    expectVerdict: false
  },
  {
    name: "governed unavailable code alongside scope",
    session: "session_mcp_parity_code_scoped",
    declaration: { skillCloseoutUnavailable: SKILL_CLOSEOUT_UNAVAILABLE_CODES[1] },
    expectVerdict: false
  },
  {
    name: "legacy sessionless sentence via noSkillReason",
    session: "session_mcp_parity_legacy",
    declaration: { noSkillReason: LEGACY_SESSIONLESS_NO_SKILL_REASON },
    expectVerdict: false
  },
  {
    name: "legacy paraphrase via noSkillReason",
    session: "session_mcp_parity_paraphrase",
    // Not the canonical sentence — matches only the /no session scope/i bridge pattern.
    declaration: { noSkillReason: "Closing out with no session scope on this lane, so nothing was rated." },
    expectVerdict: false
  },
  {
    name: "real 40-character verdict",
    session: "session_mcp_parity_verdict",
    declaration: { noSkillReason: "Repaired one lane-specific fixture path; not reusable anywhere else." },
    expectVerdict: true
  }
] as const;

/** The two rejected inputs from the same review, plus the boundary neighbours around each rule. */
const REJECTED_REASONS = [
  { name: "under the length floor", reason: "too short ok" },
  { name: "generic and short", reason: "nothing durable" },
  { name: "long enough but built only from generic words", reason: "no new reusable skill needed" },
  { name: "exactly one character under the floor", reason: "x".repeat(DECLARED_NO_SKILL_REASON_MIN_LENGTH - 1) }
] as const;

describe("resolveMcpSkillCloseoutDeclaration", () => {
  it("returns nothing to record when neither carrier is present", () => {
    expect(resolveMcpSkillCloseoutDeclaration({ toolName: "hub_hook_event" })).toEqual({});
  });

  it("treats an empty reason as absent rather than as a rejected declaration", () => {
    expect(resolveMcpSkillCloseoutDeclaration({ toolName: "hub_hook_event", noSkillReason: "" })).toEqual({});
  });

  it("passes a legacy sentence through untouched so the bridge downstream can reclassify it", () => {
    expect(resolveMcpSkillCloseoutDeclaration({
      toolName: "hub_hook_event",
      noSkillReason: LEGACY_SESSIONLESS_NO_SKILL_REASON
    })).toEqual({ noSkillReason: LEGACY_SESSIONLESS_NO_SKILL_REASON });
  });

  it.each(SKILL_CLOSEOUT_UNAVAILABLE_CODES)("accepts the governed code %s", (code) => {
    expect(resolveMcpSkillCloseoutDeclaration({ toolName: "hub_hook_event", skillCloseoutUnavailable: code }))
      .toEqual({ skillCloseoutUnavailable: code });
  });

  it("rejects the reason before the code, so a valid code cannot smuggle a junk reason past the floor", () => {
    expect(() => resolveMcpSkillCloseoutDeclaration({
      toolName: "hub_hook_event",
      noSkillReason: "n/a",
      skillCloseoutUnavailable: SKILL_CLOSEOUT_UNAVAILABLE_CODES[1]
    })).toThrow(new RegExp(DECLARED_NO_SKILL_REASON_SHAPE));
  });

  it("names the calling tool, so an agent reading the error knows which input to fix", () => {
    expect(() => resolveMcpSkillCloseoutDeclaration({ toolName: "hub_evaluate_skill_forge", noSkillReason: "n/a" }))
      .toThrow(/^hub_evaluate_skill_forge requires /);
  });

  /**
   * Load-bearing: the core rejection text is not on the MCP sanitizer's public allowlist, so an
   * unwrapped rethrow would reach the agent as the generic "check server logs" line and the whole
   * remediation — the field names, the floor, the honest alternative — would be lost.
   */
  it.each([
    ["floor rejection", { noSkillReason: "n/a" }],
    ["contradiction rejection", { skillCloseoutUnavailable: "no_session_scope", sessionId: ASSERTED_SESSION_ID }],
    ["unknown code rejection", { skillCloseoutUnavailable: "budget_exhausted" }]
  ] as const)("survives the MCP error sanitizer intact (%s)", (_name, declaration) => {
    let thrown: unknown;
    try {
      resolveMcpSkillCloseoutDeclaration({ toolName: "hub_hook_event", ...declaration });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const sanitized = sanitizeMcpErrorForAgent(thrown);
    expect(sanitized).not.toBe(GENERIC_MCP_TOOL_ERROR);
    expect(sanitized).toBe((thrown as Error).message);
  });
});

describe("hub_hook_event closeout classification matches hub hook-stop", () => {
  it.each(ACCEPTED_CASES)("classifies the $name identically on both transports", async (testCase) => {
    const expected = cliCloseoutFor(testCase.declaration, testCase.session);

    const result = await invokeHookEvent({
      ...SCOPE,
      surface: SURFACE,
      eventName: "Stop",
      ...(testCase.session ? { sessionId: testCase.session } : {}),
      task: "wrap up a lane",
      ...testCase.declaration
    });
    const closeout = result.event.metadata?.skillForgeCloseout;

    expect(expected.closeout).toBeDefined();
    expect(closeout?.action).toBe(expected.closeout?.action);
    expect(closeout?.noSkillReason).toBe(expected.closeout?.noSkillReason);
    expect(closeout?.closeoutUnavailable).toEqual(expected.closeout?.closeoutUnavailable);
    expect(result.reason).toBe(expected.reason);
    // Non-vacuity: the two branches must actually differ, or "identical to the CLI" would be
    // satisfied by a transport that classified everything the same way.
    expect(closeout?.action === "record-no-skill").toBe(testCase.expectVerdict);
    expect(Boolean(closeout?.noSkillReason)).toBe(testCase.expectVerdict);
  });

  it.each(SKILL_CLOSEOUT_UNAVAILABLE_CODES)(
    "records %s as an unratable closeout with its governed explanation, never as a verdict",
    async (code) => {
      // Sessionless so all three codes exercise the same branch: `no_session_scope` beside a
      // session id is a contradiction, and that direction is covered in its own describe block.
      const result = await invokeHookEvent({
        ...SCOPE,
        surface: SURFACE,
        eventName: "Stop",
        task: "wrap up a lane",
        skillCloseoutUnavailable: code
      });
      const closeout = result.event.metadata?.skillForgeCloseout;

      expect(closeout?.action).toBe("closeout-unavailable");
      expect(closeout?.action).not.toBe("record-no-skill");
      expect(closeout?.noSkillReason).toBeUndefined();
      expect(closeout?.closeoutUnavailable?.reasonCode).toBe(code);
      expect(closeout?.closeoutUnavailable?.explanation).toBe(SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS[code]);
      expect(closeout?.closeoutUnavailable?.legacy).toBeUndefined();
      expect(result.reason).toContain(code);
      // The caller's own plumbing report is never turned into a memory-offload proposal.
      expect(result.requiredAction).toBeUndefined();
    }
  );

  it("carries the deprecation note when the legacy sentence is bridged over MCP", async () => {
    const result = await invokeHookEvent({
      ...SCOPE,
      surface: SURFACE,
      eventName: "Stop",
      sessionId: "session_mcp_legacy_note",
      task: "wrap up a lane",
      noSkillReason: LEGACY_SESSIONLESS_NO_SKILL_REASON
    });
    const closeout = result.event.metadata?.skillForgeCloseout;

    expect(closeout?.action).toBe("closeout-unavailable");
    expect(closeout?.closeoutUnavailable?.legacy).toBe(true);
    expect(closeout?.closeoutUnavailable?.legacyNoSkillReason).toBe(LEGACY_SESSIONLESS_NO_SKILL_REASON);
    expect(closeout?.closeoutUnavailable?.deprecationNote).toBe(SKILL_CLOSEOUT_LEGACY_DEPRECATION_NOTE);
  });

  it.each(REJECTED_REASONS)("refuses the $name noSkillReason and records nothing", async (testCase) => {
    const forgeActionsBefore = runtimeStore.snapshot().forgeActionEvents.length;
    const eventsBefore = runtimeStore.snapshot().hookEvents.length;
    // The CLI rejects the same string with the same core message.
    expect(() => assertDeclaredNoSkillReason(testCase.reason)).toThrow();

    await expect(invokeHookEvent({
      ...SCOPE,
      surface: SURFACE,
      eventName: "Stop",
      sessionId: `session_mcp_rejected_${testCase.reason.length}`,
      task: "wrap up a lane",
      noSkillReason: testCase.reason
    })).rejects.toThrow(new RegExp(DECLARED_NO_SKILL_REASON_SHAPE));

    // The guard runs before any evaluation or persistence: a rejected closeout leaves no trace.
    expect(runtimeStore.snapshot().forgeActionEvents.length).toBe(forgeActionsBefore);
    expect(runtimeStore.snapshot().hookEvents.length).toBe(eventsBefore);
  });

  it("accepts a reason exactly at the floor, so the rejection is a boundary and not a mood", async () => {
    // Not built from the generic vocabulary, exactly the minimum length.
    const atFloor = "reviewed;".padEnd(DECLARED_NO_SKILL_REASON_MIN_LENGTH, "x");
    expect(atFloor).toHaveLength(DECLARED_NO_SKILL_REASON_MIN_LENGTH);

    const result = await invokeHookEvent({
      ...SCOPE,
      surface: SURFACE,
      eventName: "Stop",
      sessionId: "session_mcp_floor_boundary",
      task: "wrap up a lane",
      noSkillReason: atFloor
    });

    expect(result.event.metadata?.skillForgeCloseout?.action).toBe("record-no-skill");
    expect(result.event.metadata?.skillForgeCloseout?.noSkillReason).toBe(atFloor);
  });
});

/**
 * The contradiction guard. Without it `skillCloseoutUnavailable: "no_session_scope"` is a strictly
 * cheaper dodge than the thing it replaces: a fixed token that satisfies the Stop contract, writes
 * no ledger row and is counted nowhere, versus a >=20-character sentence that lands in
 * `forge_action_events` where an auditor can read it. On MCP every `sessionId` is an argument the
 * caller chose to send, so it always counts as an assertion of scope.
 */
describe("hub_hook_event no_session_scope contradiction guard", () => {
  it("rejects no_session_scope when the same call carries a session id", async () => {
    const eventsBefore = runtimeStore.snapshot().hookEvents.length;

    await expect(invokeHookEvent({
      ...SCOPE,
      surface: SURFACE,
      eventName: "Stop",
      sessionId: ASSERTED_SESSION_ID,
      task: "wrap up a lane",
      skillCloseoutUnavailable: "no_session_scope"
    })).rejects.toThrow(/contradicts the resolved session scope/);

    expect(runtimeStore.snapshot().hookEvents.length).toBe(eventsBefore);
  });

  it("names both honest alternatives so the agent can self-correct without reading source", async () => {
    await expect(invokeHookEvent({
      ...SCOPE,
      surface: SURFACE,
      eventName: "Stop",
      sessionId: ASSERTED_SESSION_ID,
      task: "wrap up a lane",
      skillCloseoutUnavailable: "no_session_scope"
    })).rejects.toThrow(new RegExp(
      `${SKILL_CLOSEOUT_UNAVAILABLE_CODES[1]}[\\s\\S]*${SKILL_CLOSEOUT_UNAVAILABLE_CODES[2]}`
    ));
  });

  /**
   * The one hole this transport has that the CLI does not, named on purpose (review finding 4).
   *
   * `sessionScopeAsserted()` returns false when there is no id at all, so a client that HOLDS a
   * real session id can still claim `no_session_scope` by simply omitting the field. The guard
   * cannot see what was not sent. It is largely self-defeating rather than a free pass — the
   * resulting Stop event is session-unscoped, so the real session's closeout stays owed and no
   * ledger row is written for either — but it is the shape an auditor should recognise, so it is
   * pinned here rather than left as folklore.
   */
  it("cannot detect an omitted session id — the sessionless accept is a KNOWN shape, not a check", async () => {
    const result = await invokeHookEvent({
      ...SCOPE,
      surface: SURFACE,
      eventName: "Stop",
      task: "wrap up a lane",
      skillCloseoutUnavailable: "no_session_scope"
    });

    expect(result.event.metadata?.skillForgeCloseout?.closeoutUnavailable?.reasonCode).toBe("no_session_scope");
    // What makes it self-defeating: nothing links this closeout to a session, so it cannot satisfy
    // a scoped session's Stop contract.
    expect(result.event).not.toHaveProperty("sessionId");
  });

  it("accepts no_session_scope on a genuinely sessionless MCP closeout", async () => {
    const result = await invokeHookEvent({
      ...SCOPE,
      surface: SURFACE,
      eventName: "Stop",
      task: "wrap up a lane",
      skillCloseoutUnavailable: "no_session_scope"
    });

    expect(result.event.metadata?.skillForgeCloseout?.closeoutUnavailable?.reasonCode).toBe("no_session_scope");
  });

  it.each(["no_skills_loaded", "harness_unsupported"] as const)(
    "accepts %s alongside a session id — those claims stay true with scope",
    async (code) => {
      const result = await invokeHookEvent({
        ...SCOPE,
        surface: SURFACE,
        eventName: "Stop",
        sessionId: ASSERTED_SESSION_ID,
        task: "wrap up a lane",
        skillCloseoutUnavailable: code
      });

      expect(result.event.metadata?.skillForgeCloseout?.closeoutUnavailable?.reasonCode).toBe(code);
      expect(result.event.metadata?.skillForgeCloseout?.noSkillReason).toBeUndefined();
    }
  );
});

describe("hub_hook_event published schema", () => {
  it("advertises the unavailable codes so a model reads them off the tool definition", () => {
    const entry = toolLoader.getEntry("hub_hook_event");

    expect(Object.keys(entry!.inputSchema)).toContain("skillCloseoutUnavailable");
    for (const code of SKILL_CLOSEOUT_UNAVAILABLE_CODES) {
      expect(entry!.description).toContain(code);
    }
    // Both valid closeouts are named in the text the model sees.
    expect(entry!.description).toContain("noSkillReason");
    expect(entry!.description).toContain("skillCloseoutUnavailable");
  });
});
