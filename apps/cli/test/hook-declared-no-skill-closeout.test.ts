import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case for the declared-closeout flow; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

/**
 * hub-tool-issue 47584369 — `hub hook-stop --noSkillReason "<reason>" --json` swallowed the
 * caller's reason.
 *
 * `noSkillReason` is a global oclif flag, so the command parsed cleanly and then dropped it: the
 * hook path never read the flag, ran a full Skill Forge evaluation, and recorded ITS generic
 * verdict as the session's closeout — plus a memory-offload candidate assembled out of that
 * manufactured sentence. The fleet sessionless closeout brief hands lanes exactly this command, so
 * every sessionless lane closeout was recorded under text nobody wrote.
 *
 * These spawn the real CLI (the seam where the flag is read) on both shapes the brief emits.
 */

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

const RUN_TIMEOUT_MS = 120_000;
/**
 * A GENUINE declared verdict. This used to be the sessionless boilerplate ("… this lane has no
 * session scope."); skr-p0-0905 SKR-2 reclassified that sentence as
 * `closeout-unavailable/no_session_scope`, so it can no longer stand in for a no-skill reason —
 * see the `--skillCloseoutUnavailable` describe block below for that path.
 */
const LANE_REASON = "Reviewed one lane diff end to end; the repair is specific to that file and not reusable.";
const LEGACY_SESSIONLESS_REASON = "Skill outcomes are unavailable because this lane has no session scope.";
const GENERIC_REASON = /No repeatable workflow, correction, error recovery, integration pattern, or receipt threshold was detected\./;

interface CompactCloseout {
  decision: string;
  reason: string;
  requiredAction?: string;
  closeout?: {
    action?: string;
    noSkillReason?: string;
    shouldCreateCandidate?: boolean;
    closeoutUnavailable?: { reasonCode?: string; legacy?: boolean; deprecationNote?: string };
  };
}

/**
 * Every ambient session carrier `resolveSessionId` consults is cleared by default, so a run without
 * `--session` is genuinely sessionless no matter what harness spawned the suite. Before this the
 * inherited `CLAUDE_CODE_SESSION_ID` silently gave every "sessionless" closeout a session id.
 */
async function runHub(args: string[], extraEnv: Record<string, string> = {}) {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  let workerAdvanced = false;
  const heartbeat = setImmediate(() => { workerAdvanced = true; });
  const result = await new Promise<{
    error?: Error; signal: NodeJS.Signals | null; status: number | null; stdout: string; stderr: string;
  }>((resolveResult) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: cliRoot,
      signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      env: {
        ...parentEnv,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_STORE_PATH: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        SERAI_REQUIRE_HUB_TOKEN: "",
        SERAI_AUTH_MODE: "",
        SERAI_AGENT_TOKEN: "",
        SERAI_HUB_TOKEN: "",
        SERAI_SESSION_ID: "",
        CLAUDE_CODE_SESSION_ID: "",
        CODEX_THREAD_ID: "",
        CODEX_SESSION_ID: "",
        ...extraEnv
      }
    });
    let stdout = "";
    let stderr = "";
    let error: Error | undefined;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (caught) => { error = caught; });
    child.once("close", (status, signal) => { resolveResult({ error, signal, status, stdout, stderr }); });
    child.stdin.end();
  }).finally(() => { clearImmediate(heartbeat); });
  expect(workerAdvanced, "worker event loop must advance while CLI children run").toBe(true);
  return result;
}

async function payloadOf(args: string[], extraEnv: Record<string, string> = {}): Promise<Record<string, any>> {
  const result = await runHub(args, extraEnv);
  expect(result.status, `stdout: ${result.stdout}\nstderr: ${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout.trim()) as Record<string, any>;
}

async function closeoutOf(args: string[], extraEnv: Record<string, string> = {}): Promise<CompactCloseout> {
  return await payloadOf(args, extraEnv) as unknown as CompactCloseout;
}

const BASE_ARGS = ["hook-stop", "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex", "--json"];

describe("hub hook-stop --noSkillReason (spawned CLI)", () => {
  it.each(["--no-skill-reason", "--no_skill_reason"])(
    "accepts the %s spelling and records the declared reason",
    async (flag) => {
      const payload = await closeoutOf([...BASE_ARGS, flag, LANE_REASON]);
      expect(payload.closeout?.noSkillReason).toBe(LANE_REASON);
      expect(payload.closeout?.action).toBe("record-no-skill");
    },
    RUN_TIMEOUT_MS
  );

  it("round-trips the caller's reason on a declared no-skill closeout", async () => {
    const payload = await closeoutOf([...BASE_ARGS, "--noSkillReason", LANE_REASON]);

    expect(payload.closeout?.noSkillReason).toBe(LANE_REASON);
    expect(payload.closeout?.action).toBe("record-no-skill");
    expect(payload.closeout?.shouldCreateCandidate).toBe(false);
    expect(payload.reason).toBe(`Skill Forge recorded no_skill_reason: ${LANE_REASON}`);
    expect(payload.reason).not.toMatch(GENERIC_REASON);
    // No side effect the caller never asked for: the declared sentence is not turned into a
    // memory-offload proposal.
    expect(payload.requiredAction).toBeUndefined();
  }, RUN_TIMEOUT_MS);

  it("round-trips the caller's reason on a sessionful closeout too", async () => {
    const payload = await closeoutOf([
      ...BASE_ARGS,
      "--session",
      "5e1a0045-0000-4000-8000-000000000045",
      "--noSkillReason",
      "reviewed the diff; nothing repeatable to generalize"
    ]);

    expect(payload.closeout?.noSkillReason).toBe("reviewed the diff; nothing repeatable to generalize");
    expect(payload.reason).toBe("Skill Forge recorded no_skill_reason: reviewed the diff; nothing repeatable to generalize");
    expect(payload.reason).not.toMatch(GENERIC_REASON);
  }, RUN_TIMEOUT_MS);

  it("control: the same closeout without the flag still reports the evaluator's derived reason", async () => {
    const payload = await closeoutOf(BASE_ARGS);

    // Non-vacuity: the generic text is exactly what the flagged runs above must NOT contain.
    expect(payload.closeout?.noSkillReason).toMatch(GENERIC_REASON);
    expect(payload.reason).toMatch(GENERIC_REASON);
  }, RUN_TIMEOUT_MS);
});

/**
 * skr-p0-0905 SKR-2 — `hub hook-stop --skillCloseoutUnavailable <code>`.
 *
 * Live on 2026-09-05, 131 of the 172 forge-ledger actions ever recorded were `no-skill` rows whose
 * reason was the fleet brief's sessionless boilerplate: every codex lane recorded a plumbing
 * condition as a verdict. These spawn the real CLI — the seam where the flag is parsed and
 * validated — on the new flag, the legacy bridge, and the reason floor.
 */
describe("hub hook-stop --skillCloseoutUnavailable (spawned CLI)", () => {
  it.each(["--skill-closeout-unavailable", "--skill_closeout_unavailable"])(
    "accepts the %s spelling for an unavailable closeout",
    async (flag) => {
      const payload = await closeoutOf([...BASE_ARGS, flag, "no_session_scope"]);
      expect(payload.closeout?.action).toBe("closeout-unavailable");
      expect(payload.closeout?.closeoutUnavailable?.reasonCode).toBe("no_session_scope");
    },
    RUN_TIMEOUT_MS
  );

  it.each(["no_session_scope", "no_skills_loaded", "harness_unsupported"])(
    "records %s as closeout-unavailable rather than a no-skill verdict",
    async (code) => {
      const payload = await closeoutOf([...BASE_ARGS, "--skillCloseoutUnavailable", code]);

      expect(payload.closeout?.action).toBe("closeout-unavailable");
      expect(payload.closeout?.action).not.toBe("record-no-skill");
      expect(payload.closeout?.noSkillReason).toBeUndefined();
      expect(payload.closeout?.closeoutUnavailable?.reasonCode).toBe(code);
      expect(payload.closeout?.closeoutUnavailable?.legacy).toBeUndefined();
      expect(payload.reason).toContain(`Skill Forge closeout unavailable (${code})`);
      expect(payload.reason).not.toMatch(GENERIC_REASON);
      // No side effect the caller never asked for.
      expect(payload.requiredAction).toBeUndefined();
    },
    RUN_TIMEOUT_MS
  );

  it("reclassifies the deprecated sessionless --noSkillReason sentence and says so", async () => {
    const payload = await closeoutOf([...BASE_ARGS, "--noSkillReason", LEGACY_SESSIONLESS_REASON]);

    expect(payload.closeout?.action).toBe("closeout-unavailable");
    expect(payload.closeout?.noSkillReason).toBeUndefined();
    expect(payload.closeout?.closeoutUnavailable?.reasonCode).toBe("no_session_scope");
    expect(payload.closeout?.closeoutUnavailable?.legacy).toBe(true);
    expect(payload.closeout?.closeoutUnavailable?.deprecationNote)
      .toContain("--skillCloseoutUnavailable no_session_scope");
  }, RUN_TIMEOUT_MS);

  it("rejects an unknown code with the allowed set instead of recording anything", async () => {
    const result = await runHub([...BASE_ARGS, "--skillCloseoutUnavailable", "budget_exhausted"]);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`)
      .toContain("Expected one of: no_session_scope, no_skills_loaded, harness_unsupported.");
  }, RUN_TIMEOUT_MS);

  it.each(["n/a", "nothing", "none"])("rejects the throwaway --noSkillReason %s", async (reason) => {
    const result = await runHub([...BASE_ARGS, "--noSkillReason", reason]);

    expect(result.status).not.toBe(0);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain("one sentence naming what was done and why it is not reusable");
    expect(output).toContain("--skillCloseoutUnavailable");
  }, RUN_TIMEOUT_MS);
});

/**
 * skr-p0-0905 SKR-2 contradiction guard.
 *
 * Without it the new flag is a strictly cheaper dodge than the thing it replaces: `--noSkillReason`
 * costs a real >=20-character sentence that lands in `forge_action_events`, while
 * `--skillCloseoutUnavailable no_session_scope` is a fixed token that satisfies the Stop contract,
 * writes no ledger row and is counted nowhere. A session that HAS scope could have rated its loaded
 * skills, so that one claim is checked against the scope the CLI just resolved.
 */
describe("hub hook-stop --skillCloseoutUnavailable contradiction guard (spawned CLI)", () => {
  const SESSION_ID = "5e1a0045-0000-4000-8000-000000000045";

  it("rejects no_session_scope when --session resolves real scope, and records nothing", async () => {
    const result = await runHub([...BASE_ARGS, "--session", SESSION_ID, "--skillCloseoutUnavailable", "no_session_scope"]);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toContain("contradicts the resolved session scope");
    // Both honest paths are named, so the agent can self-correct without reading source.
    expect(output).toContain("--skillOutcomes");
    expect(output).toContain("--noSkillReason");
    expect(output).toContain("no_skills_loaded");
    expect(output).toContain("harness_unsupported");
    // Nothing was recorded as unavailable: the guard runs before the closeout is evaluated.
    expect(output).not.toContain('"action":"closeout-unavailable"');
    expect(output).not.toContain('"reasonCode"');
  }, RUN_TIMEOUT_MS);

  it("accepts no_session_scope on a genuinely sessionless closeout", async () => {
    const payload = await closeoutOf([...BASE_ARGS, "--skillCloseoutUnavailable", "no_session_scope"]);

    expect(payload.closeout?.action).toBe("closeout-unavailable");
    expect(payload.closeout?.closeoutUnavailable?.reasonCode).toBe("no_session_scope");
  }, RUN_TIMEOUT_MS);

  it.each(["no_skills_loaded", "harness_unsupported"])(
    "accepts %s alongside a resolved session id — those claims stay true with scope",
    async (code) => {
      const payload = await closeoutOf([...BASE_ARGS, "--session", SESSION_ID, "--skillCloseoutUnavailable", code]);

      expect(payload.closeout?.action).toBe("closeout-unavailable");
      expect(payload.closeout?.closeoutUnavailable?.reasonCode).toBe(code);
      expect(payload.closeout?.noSkillReason).toBeUndefined();
    },
    RUN_TIMEOUT_MS
  );

  it("rejects no_session_scope when SERAI_SESSION_ID asserts scope for the lane", async () => {
    const result = await runHub(
      [...BASE_ARGS, "--skillCloseoutUnavailable", "no_session_scope"],
      { SERAI_SESSION_ID: SESSION_ID }
    );

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("contradicts the resolved session scope");
  }, RUN_TIMEOUT_MS);

  it.each(["CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID"])(
    "still accepts no_session_scope when only the ambient host carrier %s is set",
    async (carrier) => {
      // Load-bearing: a codex lane ALWAYS inherits CODEX_THREAD_ID and Claude Code always exports
      // CLAUDE_CODE_SESSION_ID, so rejecting on an ambient host id would break the exact command
      // the sessionless fleet brief hands every lane.
      const payload = await closeoutOf(
        [...BASE_ARGS, "--skillCloseoutUnavailable", "no_session_scope"],
        { [carrier]: SESSION_ID }
      );

      expect(payload.closeout?.action).toBe("closeout-unavailable");
      expect(payload.closeout?.closeoutUnavailable?.reasonCode).toBe("no_session_scope");
    },
    RUN_TIMEOUT_MS
  );
});

/**
 * Both entry points now run the single core `declaredNoSkillReason` path. Before consolidation the
 * standalone verb owned its own CLI-side rewrite that bumped `confidence` to
 * `max(confidence, 0.95)` after the receipt was minted, so the two verbs reported different
 * confidence for the same declaration and only one of them was covered by `outputHash`.
 */
describe("declared no-skill closeout parity across hub skill-forge and hub hook-stop", () => {
  const PARITY_REASON = "Nothing reusable emerged from this lane.";
  const FORGE_ARGS = [
    "skill-forge",
    "--workspace",
    "ws_demo",
    "--project",
    "proj_serai",
    "--actor",
    "agent_codex",
    "--surface",
    "codex",
    "--json",
    "--verbose"
  ];
  const HOOK_VERBOSE_ARGS = [...BASE_ARGS, "--verbose"];

  it("records the same closeout semantics from either verb", async () => {
    const forgeDeclared = await payloadOf([...FORGE_ARGS, "--noSkillReason", PARITY_REASON]);
    const forgeDerived = await payloadOf(FORGE_ARGS);
    const hookDeclared = await payloadOf([...HOOK_VERBOSE_ARGS, "--noSkillReason", PARITY_REASON]);
    const hookDerived = await payloadOf(HOOK_VERBOSE_ARGS);

    // Reason verbatim, from both verbs.
    expect(forgeDeclared.decision.noSkillReason).toBe(PARITY_REASON);
    expect(hookDeclared.skillForge.decision.noSkillReason).toBe(PARITY_REASON);
    expect(forgeDerived.decision.noSkillReason).not.toBe(PARITY_REASON);
    expect(hookDerived.skillForge.decision.noSkillReason).not.toBe(PARITY_REASON);

    // The declaration is the verdict, on the recommendation as well as the decision.
    for (const declared of [forgeDeclared.decision, hookDeclared.skillForge.decision]) {
      expect(declared.action).toBe("record-no-skill");
      expect(declared.shouldCreateCandidate).toBe(false);
      expect(declared.evidence.explicitNoSkillCloseout).toBe(true);
    }
    expect(forgeDeclared.recommendation.suggestedAction).toBe("record-no-skill");
    expect(hookDeclared.skillForge.recommendation.suggestedAction).toBe("record-no-skill");

    // Same confidence doctrine: declaring a reason never rewrites confidence on either verb, and
    // the recommendation reports the decision's own number rather than a synthetic floor.
    // Non-vacuity for the removed 0.95 bump: the derived confidences are below it, so a
    // reintroduced floor would break these equalities.
    expect(forgeDerived.decision.confidence).toBeLessThan(0.95);
    expect(hookDerived.skillForge.decision.confidence).toBeLessThan(0.95);
    expect(forgeDeclared.decision.confidence).toBe(forgeDerived.decision.confidence);
    expect(hookDeclared.skillForge.decision.confidence).toBe(hookDerived.skillForge.decision.confidence);
    expect(forgeDeclared.recommendation.confidence).toBe(forgeDeclared.decision.confidence);
    expect(hookDeclared.skillForge.recommendation.confidence).toBe(hookDeclared.skillForge.decision.confidence);

    // Same receipt shape: the declaration is legible from the receipt on both verbs.
    expect(forgeDeclared.receipt.metadata.explicitNoSkillCloseout).toBe(true);
    expect(forgeDeclared.receipt.metadata.noSkillReason).toBe(PARITY_REASON);
    expect(hookDeclared.skillForge.receipt.metadata.explicitNoSkillCloseout).toBe(true);
    expect(hookDeclared.skillForge.receipt.metadata.noSkillReason).toBe(PARITY_REASON);
    expect(forgeDeclared.receipt.metadata.skillForgeCloseout.noSkillReason).toBe(PARITY_REASON);
    expect(hookDeclared.skillForge.receipt.metadata.skillForgeCloseout.noSkillReason).toBe(PARITY_REASON);
  }, RUN_TIMEOUT_MS);
});
