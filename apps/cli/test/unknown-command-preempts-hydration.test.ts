import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { hydrationPlanForCliCommand } from "@serai/core";
import { commands } from "../src/cli-help.js";
import { validateCliCommand } from "../src/cli-problem.js";
import { commandVariantFor } from "../src/dispatch/helpers.js";
import { MULTI_COMMAND_TEST_TIMEOUT_MS, runHub } from "./cli-subprocess-helpers.js";

/**
 * W-36-14 — an unknown verb must be refused BEFORE any store or network access.
 *
 * The defect the discriminated plan closes: a label with no entry in the core diet map resolved
 * to `undefined`, which the Supabase backend reads as "hydrate every facet" — the ~70-select
 * unsectioned refresh, with no deadline. A typo therefore had a whole-workspace price tag.
 *
 * The env below is the proof harness: a service-role Supabase config pointed at a closed port. A
 * verb that actually reaches the store under it fails with `backend_unavailable` (verified by hand
 * against this exact env; it is not run here because the retry/backoff path takes ~57s under an
 * empty HOME). An `unknown_command` answer under this env is therefore positive evidence that
 * nothing was read, and the source-order case below pins the ordering that guarantees it.
 */
const UNROUTABLE_STORE_ENV = {
  // Blank the helper's demo opt-in so the runtime selects the Supabase backend, not fixtures.
  SERAI_RUNTIME_MODE: "",
  NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:1",
  SUPABASE_URL: "http://127.0.0.1:1",
  SUPABASE_SERVICE_ROLE_KEY: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
  // A short per-query budget, so a regression that DID reach the store fails fast and loudly
  // instead of stalling the suite on the default budget.
  SERAI_SUPABASE_TIMEOUT_MS: "1500"
};

const UNKNOWN_VERB = "definitely-not-a-hub-verb";

describe("unknown command refusal (W-36-14)", () => {
  it("resolves the unknown verb to a kind:none hydration plan", () => {
    expect(hydrationPlanForCliCommand(UNKNOWN_VERB)).toEqual({ kind: "none" });
    expect(commands).not.toContain(UNKNOWN_VERB);
  });

  it("produces the unknown_command problem locally, without a store", () => {
    const problem = validateCliCommand(
      UNKNOWN_VERB,
      commandVariantFor(UNKNOWN_VERB, [UNKNOWN_VERB]),
      [UNKNOWN_VERB],
      commands
    );
    expect(problem).toMatchObject({
      code: "unknown_command",
      message: `Unknown command "${UNKNOWN_VERB}".`,
      retryable: false
    });
    expect(problem?.hint).toContain("hub commands");
  });

  it(
    "exits non-zero with the exact message and reads nothing, even with a live-looking backend configured",
    async () => {
      const result = await runHub([UNKNOWN_VERB], UNROUTABLE_STORE_ENV);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(`Unknown command "${UNKNOWN_VERB}".\nfix: Run 'hub commands' to list commands.\n`);
      // The refusal is local. A verb that reached hydration under this env fails on the closed
      // port instead, with a `backend_unavailable` envelope — so this assertion is the evidence.
      expect(result.stderr).not.toMatch(/backend_unavailable|temporarily unavailable|hydrat/i);
    },
    MULTI_COMMAND_TEST_TIMEOUT_MS
  );

  it(
    "emits the same unknown_command envelope on the machine-readable surface",
    async () => {
      const result = await runHub([UNKNOWN_VERB, "--json"], UNROUTABLE_STORE_ENV);

      expect(result.code).toBe(1);
      expect(result.stdout.endsWith("\n")).toBe(true);
      expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        error: {
          code: "unknown_command",
          message: `Unknown command "${UNKNOWN_VERB}".`,
          hint: "Run 'hub commands' to list commands.",
          retryable: false
        },
        failure: {
          ok: false, code: "TOOL_NOT_FOUND", category: "stale_catalog",
          message: `Unknown command "${UNKNOWN_VERB}".`,
          retryable: false, restartRequired: false,
          recovery: "Run 'hub commands' to list commands.",
          doNotRetrySameRoute: true
        }
      });
    },
    MULTI_COMMAND_TEST_TIMEOUT_MS
  );

  it("refuses the label BEFORE store selection, authentication, and hydration", () => {
    // The spawned case above proves the behavior; this pins the ORDERING that produces it, so a
    // later refactor cannot move the registry check below `resolveStoreForCommand` and reintroduce
    // "a typo costs a full-workspace read" without a red. Reading source is the point: there is no
    // runtime seam between "validated the verb" and "selected a store".
    const indexSource = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../src/index.ts"), "utf8");
    const runStart = indexSource.indexOf("  async run() {");
    const runEnd = indexSource.indexOf("  private async dispatch(");
    expect(runStart).toBeGreaterThan(-1);
    expect(runEnd).toBeGreaterThan(runStart);
    const runBody = indexSource.slice(runStart, runEnd);

    const validateAt = runBody.indexOf("validateCliCommand(command, commandVariant, this.argv, commands)");
    expect(validateAt).toBeGreaterThan(-1);
    for (const laterCall of [
      "resolveStoreForCommand(",
      "hydrateRuntimeStore(",
      "this.dispatch(commandVariant"
    ]) {
      const at = runBody.indexOf(laterCall);
      expect(at, `${laterCall} must not run before the unknown-command gate`).toBeGreaterThan(validateAt);
    }
  });

  it("advertises a subcommand hint instead of a bare rejection for a bare topic", () => {
    // The refusal must stay useful: a real topic with a missing subcommand is a different
    // problem from a verb that does not exist, and both must resolve before the store.
    const problem = validateCliCommand("tasks", commandVariantFor("tasks", ["tasks"]), ["tasks"], commands);
    expect(problem?.code).toBe("unknown_command");
    expect(problem?.message).toBe('Command "tasks" needs a subcommand.');
  });
});
